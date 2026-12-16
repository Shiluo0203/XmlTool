/* PGM thumbnail cache — cache-first for /map/{id}/pgm.
 * The backend sends these with Cache-Control: no-store and no ETag, so the
 * browser re-downloads every full-resolution thumbnail on each route change.
 * Cache API put() ignores HTTP cache directives, so we can cache them here.
 * Map ids are snowflake-unique (a re-import creates a NEW id), so a cached
 * entry can never go stale for a given id.
 *
 * 限额（2026-12-09 修订）：缓存是"原图"，单张可能几十 MB。
 *   - 条目上限 MAX_ENTRIES：超出按插入顺序淘汰最旧的，避免磁盘无限增长
 *   - 体积上限 MAX_BYTES：超大原图不入缓存（大图解码才是卡顿主因，缓存它没有收益）
 *   - 版本号从 v1 升到 v2：activate 时清掉旧版本，回收此前存下的整批大图
 */
var CACHE_NAME = 'xt-pgm-v2';
var MAX_ENTRIES = 24;
var MAX_BYTES = 4 * 1024 * 1024;

self.addEventListener('install', function () { self.skipWaiting(); });

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (names) {
      return Promise.all(
        names.filter(function (n) { return n !== CACHE_NAME; })
          .map(function (n) { return caches.delete(n); })
      );
    }).then(function () { return self.clients.claim(); })
  );
});

function trim(cache) {
  return cache.keys().then(function (keys) {
    if (keys.length <= MAX_ENTRIES) return null;
    var drop = keys.slice(0, keys.length - MAX_ENTRIES);
    return Promise.all(drop.map(function (k) { return cache.delete(k); }));
  });
}

self.addEventListener('fetch', function (e) {
  if (e.request.method !== 'GET') return;
  if (!/\/map\/\d+\/pgm(\?.*)?$/.test(e.request.url)) return;
  e.respondWith(
    caches.open(CACHE_NAME).then(function (cache) {
      return cache.match(e.request).then(function (hit) {
        if (hit) return hit;
        return fetch(e.request).then(function (res) {
          if (res && res.ok) {
            var len = parseInt(res.headers.get('content-length') || '0', 10);
            // 没有长度信息时按"过大"处理，宁可不缓存也不要写满磁盘
            if (len > 0 && len <= MAX_BYTES) {
              return cache.put(e.request, res.clone())
                .then(function () { return trim(cache); })
                .then(function () { return res; });
            }
          }
          return res;
        });
      });
    })
  );
});
