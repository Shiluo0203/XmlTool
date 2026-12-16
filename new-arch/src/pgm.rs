use anyhow::{bail, Result};

pub struct Pgm {
    pub width: u32,
    pub height: u32,
    pub maxval: u16,
    /// 按 maxval 位宽解码后的灰度值（0..=maxval）
    pub data: PgmData,
}

pub enum PgmData {
    Eight(Vec<u8>),
    Sixteen(Vec<u16>),
}

/// 解析二进制 PGM（P5）。ROS 地图的 map_image.pgm 就是这个格式。
/// header 里允许出现 # 注释行，且空白/换行位置不固定。
pub fn parse_p5(bytes: &[u8]) -> Result<Pgm> {
    if bytes.len() < 2 || &bytes[0..2] != b"P5" {
        bail!("not a binary PGM (P5) file");
    }
    let mut pos = 2usize;
    let mut nums = [0u32; 3];
    for i in 0..3 {
        // 跳过空白与注释
        loop {
            while pos < bytes.len() && bytes[pos].is_ascii_whitespace() {
                pos += 1;
            }
            if pos < bytes.len() && bytes[pos] == b'#' {
                while pos < bytes.len() && bytes[pos] != b'\n' {
                    pos += 1;
                }
            } else {
                break;
            }
        }
        let start = pos;
        while pos < bytes.len() && bytes[pos].is_ascii_digit() {
            pos += 1;
        }
        if start == pos {
            bail!("bad PGM header");
        }
        nums[i] = std::str::from_utf8(&bytes[start..pos])?.parse::<u32>()?;
    }
    // header 之后必须恰好一个空白字节，然后是像素数据
    if pos >= bytes.len() || !bytes[pos].is_ascii_whitespace() {
        bail!("bad PGM header terminator");
    }
    pos += 1;

    let (w, h, maxval) = (nums[0], nums[1], nums[2]);
    if w == 0 || h == 0 {
        bail!("bad PGM size");
    }
    if maxval == 0 || maxval > 65535 {
        bail!("bad PGM maxval");
    }

    let count = (w as usize) * (h as usize);
    if maxval < 256 {
        let need = count;
        if bytes.len() < pos + need {
            bail!("truncated PGM data: need {}, got {}", need, bytes.len() - pos);
        }
        Ok(Pgm {
            width: w,
            height: h,
            maxval: maxval as u16,
            data: PgmData::Eight(bytes[pos..pos + need].to_vec()),
        })
    } else {
        let need = count * 2;
        if bytes.len() < pos + need {
            bail!("truncated 16-bit PGM data: need {}, got {}", need, bytes.len() - pos);
        }
        let mut out = Vec::with_capacity(count);
        for i in 0..count {
            let hi = bytes[pos + i * 2] as u16;
            let lo = bytes[pos + i * 2 + 1] as u16;
            out.push((hi << 8) | lo);
        }
        Ok(Pgm {
            width: w,
            height: h,
            maxval: maxval as u16,
            data: PgmData::Sixteen(out),
        })
    }
}

/// 转成 PNG。前端用 <img src="/map/{id}/pgm">，只能吃常规图片格式。
pub fn to_png(pgm: &Pgm) -> Result<Vec<u8>> {
    use image::{ImageBuffer, ImageFormat, Luma};
    let mut buf: Vec<u8> = Vec::new();
    match &pgm.data {
        PgmData::Eight(v) => {
            let img: ImageBuffer<Luma<u8>, Vec<u8>> =
                ImageBuffer::from_raw(pgm.width, pgm.height, v.clone())
                    .ok_or_else(|| anyhow::anyhow!("bad buffer size"))?;
            img.write_to(&mut std::io::Cursor::new(&mut buf), ImageFormat::Png)?;
        }
        PgmData::Sixteen(v) => {
            let img: ImageBuffer<Luma<u16>, Vec<u16>> =
                ImageBuffer::from_raw(pgm.width, pgm.height, v.clone())
                    .ok_or_else(|| anyhow::anyhow!("bad buffer size"))?;
            img.write_to(&mut std::io::Cursor::new(&mut buf), ImageFormat::Png)?;
        }
    }
    Ok(buf)
}

impl Pgm {
    /// 读出真实尺寸，用于列表缩略时校验数据库里的宽高
    pub fn dims(&self) -> (u32, u32) {
        (self.width, self.height)
    }
    pub fn maxval(&self) -> u16 {
        self.maxval
    }
}
