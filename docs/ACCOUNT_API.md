# Account + cloud library API

Бэкенд: `worker/accounts.js` (Cloudflare Worker), хранилище — KV namespace `vkmu-accounts`.
База по умолчанию: `https://vkmu-accounts.vkmu-proxy-ru1.workers.dev` (константа `ACCOUNT_URL` в `js/config.js`).
Локальный `node server.mjs` отдаёт тот же API по `http://localhost:8080/api/account/*`.

Все ответы — JSON (`content-type: application/json; charset=utf-8`), `cache-control: no-store`, CORS `*`.
Ошибки: `{ "error": "текст" }` и HTTP-статус (`400` валидация, `401` вход/сессия/пароль, `409` логин занят, `413` слишком большое тело, `503` нет KV-биндинга).

## Авторизация

- После `register`/`login` сервер выдаёт `token` (64 hex-символа). Клиент хранит его только у себя (в PWA — `localStorage`, ключ `vkmu_account_v1`) и шлёт заголовком:
  `Authorization: Bearer <token>`
- Сессия живёт 180 дней; смена пароля инвалидирует остальные сессии (у них меняется `pwv`).
- Пароли хранятся как PBKDF2-SHA256, 100 000 итераций, случайная соль 16 байт. В открытом виде не хранятся и не логируются.
- Логин: 3–32 символа (`\p{L}\p{N}`, `. _ @ + -`), регистронезависимый (`KillyWilly` == `killywilly`).
- Пароль: 6–128 символов.

## Эндпоинты

| Метод | Путь | Тело / заголовок | Ответ |
|---|---|---|---|
| POST | `/account/register` | `{ login, password, device? }` | `{ ok, token, expiresAt, user, library }` |
| POST | `/account/login` | `{ login, password, device? }` | `{ ok, token, expiresAt, user }` |
| POST | `/account/logout` | Bearer | `{ ok: true }` — удаляет текущую сессию |
| GET | `/account/me` | Bearer | `{ ok, user }` |
| GET | `/account/library` | Bearer | `{ ok, rev, updatedAt, data }` |
| POST | `/account/sync` | Bearer, `{ data, baseRev, device? }` | `{ ok, rev, updatedAt, data, unchanged? }` |
| POST | `/account/password` | Bearer, `{ current, next }` | `{ ok, pwv }` |
| POST | `/account/delete` | Bearer, `{ password }` | `{ ok: true }` — удаляет аккаунт, сессию и облачную библиотеку |

`user`: `{ uid, login, createdAt, admin }`. `admin` — `true` только для логинов из `ADMIN_LOGINS` (`worker/accounts.js`); клиент использует флаг только для выбора локального журнала: владелец видит подробные диагностические логи, остальные аккаунты — только ошибки. `device` — необязательные метаданные сессии:
`{ platform, label, browser, standalone, app }` (обрезаются до коротких строк).

### Синхронизация

`POST /account/sync`:

```json
{
  "data": { ...snapshot... },
  "baseRev": 12,
  "device": { "platform": "windows", "label": "windows · desktop", "browser": "webview2", "app": "win" }
}
```

- `baseRev` равен текущему `rev` на устройстве → сервер **заменяет** снимок (удаления из избранного/плейлистов/каталога доезжают до облака). Новый `rev = rev + 1`.
- `baseRev` устарел, отсутствует или `null` (первый вход на устройстве, офлайн-правки) → сервер **объединяет** облако и присланный снимок, возвращает объединённый `data` и новый `rev`.
- Если объединённый снимок совпадает с сохранённым, запись в KV не делается, возвращается `unchanged: true` и прежний `rev`.
- Тело запроса ограничено 8 МиБ; число сущностей ограничено (`catalog` 6000, `playlists` 300, `favorites` 3000, `onlineFavorites` 800, `history` 80, `wavePool` 800, `waveStats`/`sourceMap`/`sourcePrefs` 6000, `waveDisliked` 3000).

Правила слияния (`mergeLibrary`):
- `catalog` — по id: поля объединяются, значения клиента приоритетнее;
- `favorites`, `waveDisliked` — объединение без дублей (сначала клиентские);
- `onlineFavorites` — по id, клиентские поля поверх серверных;
- `playlists` — по id: `trackIds` объединяются, пустые поля заполняются с другой стороны;
- `history` — по id: запись с большим `playedAt`, сортировка по убыванию, максимум 80;
- `waveStats` — по id: максимум по `plays/completions/skips/dislikes/lastPlayedAt`;
- `wavePool` — по id: запись с большим `addedAt`;
- `sourceMap` — по id: запись с большим `at`;
- `sourcePrefs` — объединение, клиент приоритетнее;
- `config` — известные ключи клиента поверх серверных.

### Формат `data` (snapshot)

```json
{
  "v": 1,
  "catalog": { "<trackId>": { "id": "…", "title": "…", "artist": "…", "source": "vk", "durationMs": 190000, "cover": "…" } },
  "playlists": [{ "id": "vk1", "title": "…", "source": "vk", "sourceId": "…", "cover": "…", "trackIds": ["…"] }],
  "favorites": ["<trackId>", "…"],
  "onlineFavorites": [{ "id": "online:soundcloud:42", "title": "…", "source": "soundcloud", "sourceKey": "42" }],
  "sourceMap": { "<trackId>": { "provider": "soundcloud", "providerId": "…", "score": 0.9, "matchTitle": "…", "matchArtist": "…", "at": 1700000000000 } },
  "sourcePrefs": { "<trackId>": "soundcloud" },
  "waveStats": { "<trackId>": { "plays": 3, "completions": 1, "skips": 0, "dislikes": 0, "lastPlayedAt": 1700000000000 } },
  "wavePool": { "<trackId>": { "source": "vk", "addedAt": 1700000000000 } },
  "waveDisliked": ["<trackId>"],
  "history": [{ "id": "<trackId>", "playedAt": 1700000000000, "track": { "id": "…", "title": "…", "artist": "…", "source": "…", "cover": "…" } }],
  "config": {
    "volume": 0.8, "repeat": "all", "shuffle": true,
    "waveMode": "balanced", "waveLang": "ru",
    "waveGenres": ["rap"], "waveMoods": ["calm"], "waveEras": ["2020s"],
    "waveHideExplicit": false, "waveHideRemixes": false, "waveMaxDuration": false,
    "waveSources": ["vk", "yandex"]
  }
}
```

Пользовательские плейлисты хранятся в том же массиве `playlists` с `source: "custom"` и `id` вида `custom:…`; их можно создавать, переименовывать, удалять и наполнять треками прямо в приложении.

**Никогда не синхронизируются** (сервер отбрасывает эти поля даже если старый клиент их прислал):
`config.proxy`, `config.vkToken`, `config.vkP`, `config.vkRemixsid`, `config.vkRemixnsid`, `config.vkUid`, `config.vkName`, `config.yandexToken`, `config.yandexRefresh`, `config.yandexUid`, `config.yandexName`, а также любые неизвестные поля верхнего уровня (в том числе legacy-поля старых версий `config.spotifyCookie`, `config.spotifyUid`, `config.spotifyName`, `config.spotifyToken`). Токены VK/Яндекса остаются только в локальном хранилище устройства. Импорт Spotify не использует токены и cookie, поэтому синхронизировать нечего.

## Как подключать Windows-порт

1. `POST /account/login` (или `/account/register`) с логином/паролем → сохранить `token`, `user.login`, `expiresAt` локально.
2. Первый вход/старт: `POST /account/sync` с `baseRev: null` и текущим локальным снимком (или пустым `{}`) → применить полученный `data` и запомнить `rev`. Это объединит локальную библиотеку с облаком.
3. После локальных изменений: `POST /account/sync` с `baseRev = последний rev` (не чаще ~1 раза в 25–30 с, батчить избранное/историю/плейлисты). Применить `data` из ответа, обновить `rev`.
4. Периодически (раз в 60 с при активном окне, при возврате фокуса, при `online`) — `GET /account/library`; если `rev` больше локального, применить `data`.
5. При `401` — очистить локальный токен и попросить войти заново.

Пример (PowerShell):

```powershell
$api = 'https://vkmu-accounts.vkmu-proxy-ru1.workers.dev'
$login = Invoke-RestMethod "$api/account/login" -Method Post -ContentType 'application/json' -Body (@{ login = 'killywilly'; password = '…' } | ConvertTo-Json)
$headers = @{ Authorization = "Bearer $($login.token)" }
$lib = Invoke-RestMethod "$api/account/library" -Headers $headers
$body = @{ data = @{ v = 1; favorites = @('t1'); catalog = @{ t1 = @{ id = 't1'; title = 'Track'; artist = 'Artist'; source = 'vk' } } }; baseRev = $lib.rev } | ConvertTo-Json -Depth 20
$saved = Invoke-RestMethod "$api/account/sync" -Headers $headers -Method Post -ContentType 'application/json' -Body ([Text.Encoding]::UTF8.GetBytes($body))
$saved.rev
```
