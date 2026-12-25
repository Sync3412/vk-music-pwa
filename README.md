# VK Music Uncensored — PWA

iOS-версия (и любая другая) приложения VK Music Uncensored в виде PWA: ставится на iPhone через Safari → «На экран Домой», хостинг — GitHub Pages, прокси — один Cloudflare Worker.

- **Каталог** (VK, Яндекс Музыка) — только метаданные: названия, артисты, длительности, обложки.
- **Звук** — SoundCloud: поиск → скоринг совпадений (ремиксы/каверы/slowed и обрезки по длительности отсекаются) → HLS-поток прямо в `<audio>`. На iOS HLS играет нативно, на десктопе — через `hls.js`.
- **«Моя волна»** — умная бесконечная очередь: избранное и онлайн-избранное, история (плей/докрутки/скипы), рекомендации VK (`audio.getRecommendations`) и Яндекс Музыки (rotor), похожие треки и артисты из SoundCloud (`related` + поиск), жанровое исследование; режимы «Знакомое / Баланс / Новое», кнопка «не нравится» и пересборка будущего очереди после каждого сигнала.
- **Избранное**, «Понравившиеся», выбор источника-кэша, статистика прослушиваний.
- **Ноль аудиофайлов на диске** — только поток.

## Онлайн

- Приложение: https://sync3412.github.io/vk-music-pwa/
- Прокси (Cloudflare Pages Functions): `https://vkmu-proxy.pages.dev` — уже прописан в `js/config.js` (`PROXY_URL`), можно переопределить в приложении в «Настройки → Прокси».

## Локально (десктоп / телефон в той же Wi-Fi)

```bash
npm start          # http://localhost:8080 + LAN IP в выводе
```

`server.mjs` отдаёт статику и монтирует тот же обработчик прокси, что и Worker, под `/api/*`. На телефоне открыть `http://<LAN-IP>:8080/` (PWA-иконка с HTTP тоже ставится, но service worker и оффлайн-кэш требуют HTTPS).

## Деплой прокси (Cloudflare Worker, бесплатно)

```bash
cd worker
npx wrangler login
npx wrangler deploy
```

После деплоя wrangler напечатает URL вида `https://vkmu-proxy.<subdomain>.workers.dev`. Впиши его в `js/config.js` (`PROXY_URL`) или в «Настройки → Прокси» на телефоне.

Worker проксирует:
- `/sc/search`, `/sc/stream` — SoundCloud (client_id скрейпится с soundcloud.com, при неудаче берётся закреплённый `FALLBACK_SC_CLIENT_ID`; можно задать `SC_CLIENT_ID` в `wrangler.toml`);
- `/ym/device`, `/ym/token`, `/ym/api/*` — OAuth Device Flow и API Яндекс Музыки;
- `/vk/*` — методы VK API: пробует web-профиль (`api.vk.ru`, Firefox UA), при ошибке токена/доступа автоматически повторяет запрос в профиле Kate Mobile (`api.vk.com`, `v=5.131`, Kate UA) и legacy-профиле;
- `/vkkate/*` — тот же VK-прокси, но профиль Kate Mobile пробуется первым (использует новый PWA).

CORS: `Access-Control-Allow-Origin: *`, preflight отвечает на `OPTIONS`.

## Что проверено

- `npm test` — юнит-тесты скоринга и «Волны».
- Локальный E2E в браузере: поиск SoundCloud → воспроизведение HLS → избранное → каталог → «Волна» с добором треков → экран настроек.
- `/api/ym/device` — Яндекс выдаёт код устройства.

## Ограничения v0.1

- YouTube как fallback отсутствует: `yt-dlp` в браузере не запустить, а `googlevideo`-ссылки привязаны к IP. При необходимости — отдельный релей на ПК/VPS.
- VK-вход по cookies невозможен из браузера (Safari не отдаёт чужие cookies), поэтому в «Настройках → VK» — OAuth implicit flow приложения Kate Mobile (`client_id=2685278`): «Войти через VK» открывает `oauth.vk.com/authorize?...&redirect_uri=https://oauth.vk.com/blank.html&response_type=token&revoke=1&v=5.131`. После «Разрешить» VK открывает страницу с 405/пустую — это нормально, токен уже в адресе (`#access_token=…`). Адрес копируется целиком и вставляется в поле; токен проверяется через `users.get`, затем сразу идёт импорт. Можно вставить и просто сырой `access_token`. Web-токены приложения 6287487 (через `web_token`) прокси тоже принимает.
- Глобальных горячих клавиш на iOS нет; управление — с экрана и с лок-скрина (MediaSession).
- Установка — только вручную: Safari → «Поделиться» → «На экран Домой».

## Структура

```
index.html            экран приложения (4 вкладки)
css/styles.css        тёмная мобильная тема, safe-area
js/app.js             UI, очереди, резолвер, импорт, настройки
js/player.js          <audio> + hls.js / нативный HLS
js/score.js           скоринг кандидатов (порт с десктопа)
js/wave.js            движок «Моей волны» (порт с десктопа)
js/yandex.js          импорт Яндекс Музыки (Device Flow)
js/vk.js              импорт VK (по токену)
js/api.js             клиент прокси
js/store.js           localStorage-состояние
worker/core.js        общий обработчик прокси (Worker + Node)
worker/worker.js      точка входа Cloudflare Worker
server.mjs            локальный сервер + /api
tests/                node --test-совместимые тесты
```
