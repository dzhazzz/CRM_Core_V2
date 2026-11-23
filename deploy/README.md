# Развёртывание CRM через Docker Compose

Целевая среда — Ubuntu 24.04 LTS, Linux AMD64, Docker Engine 28.0.0 или новее и Docker Compose Plugin 2.33.1 или новее. Проверьте версии команды Docker и плагина перед запуском. Compose использует `gw_priority`, чтобы CRM выходила во внешнюю сеть через `edge`.

## Подготовка

1. Разместите содержимое `deploy/` в `/opt/crm-core/` и выполняйте команды из этого каталога. Проверьте существующие проекты, контейнеры, сети, тома и занятость портов. При совпадении имени `crm-core` проверьте принадлежность ресурсов по меткам `com.docker.compose.project`, `io.github.dzhazzz.crm-core.product` и `io.github.dzhazzz.crm-core.installation-id`. При несовпадении меток остановитесь до выяснения принадлежности.
2. Создайте локальный `.env` на основе `.env.example`. Укажите UUIDv4 в `CRM_INSTALLATION_ID` один раз и сохраняйте его и имя проекта при пересоздании контейнеров. Укажите имя базы и настройки выбранного прокси. В `.env` указываются только пути к файлам секретов.
3. Подготовьте файловые секреты по [инструкции](secrets/README.md). `config/redis.conf` задаёт параметры Redis, `caddy/Caddyfile` направляет запросы на `app:3000`.
4. Для клиентской установки замените локальный тег в `CRM_APP_IMAGE` на фиксированный тег готового образа из приватного GHCR. Выполните авторизацию на хосте с правом чтения через Docker Credential Helper с отдельным `pass + GPG`, как описано в [инструкции установки](../docs/INSTALLATION.md). Загрузите готовые образы вручную перед запуском. В локальной среде используйте уже собранный образ TASK-005 и загрузите только отсутствующие инфраструктурные образы.

## Выбор Reverse Proxy

Используйте `compose.yaml` с **одним** дополнением. Одновременное применение обоих дополнений запрещено.

| Режим | Дополнение | Доступ |
|---|---|---|
| A — собственный Caddy | `compose.caddy.yaml` | Caddy публикует TCP 80/443 и принимает внешний трафик. `app` доступен Caddy в сети `edge`. Для публичного TLS укажите домен и обеспечьте достижимость портов для ACME. При изменении хостовых портов отдельно проверьте условия TLS и перенаправления. |
| B — существующий Reverse Proxy | `compose.external-proxy.yaml` | `app` публикуется на `127.0.0.1:${CRM_HOST_PORT}` хоста. По умолчанию порт 3000. Для сценария нужен уже настроенный upstream на этом адресе. Caddy в состав режима B не входит. |

Прокси из другого Docker-контейнера не получит доступ к хостовому loopback по этой схеме. Для такого прокси потребуется отдельно согласованное сетевое подключение. В обоих режимах PostgreSQL и Redis остаются без публикации портов в сети `data`. При переходе из A в B сначала остановите и удалите контейнер Caddy текущей установки, проверив его метки. Сохраните тома Caddy.

Проверка итоговой конфигурации режима A:

```sh
docker compose --env-file .env -f compose.yaml -f compose.caddy.yaml config
```

Проверка итоговой конфигурации режима B:

```sh
docker compose --env-file .env -f compose.yaml -f compose.external-proxy.yaml config
```

Сверьте образы, проект, метки, сети и порты. В A ожидаются только порты Caddy. В B ожидается только loopback-публикация `app`. У постоянных сервисов должна быть политика `restart: "no"`.

## Ручной запуск и остановка

Пример команд для режима A. Для режима B подставляйте `compose.external-proxy.yaml` вместо `compose.caddy.yaml` и пропускайте операции с Caddy.

1. Запустите хранилища из уже загруженных образов:

   ```sh
   docker compose --env-file .env -f compose.yaml -f compose.caddy.yaml up -d --pull never postgres redis
   ```

2. Проверьте фактические UID/GID основных процессов и доступность хранилищ. В командах подставьте выбранные имя БД и имя оператора Redis. `psql` и `redis-cli` запросят пароли интерактивно. Сверьте UID/GID с `id postgres` и `id redis` в соответствующих контейнерах. Проверка прав описана в [инструкции по секретам](secrets/README.md).

   ```sh
   docker compose --env-file .env -f compose.yaml -f compose.caddy.yaml exec postgres grep -E '^(Uid|Gid):' /proc/1/status
   docker compose --env-file .env -f compose.yaml -f compose.caddy.yaml exec redis grep -E '^(Uid|Gid):' /proc/1/status
   docker compose --env-file .env -f compose.yaml -f compose.caddy.yaml exec postgres psql -h 127.0.0.1 -U postgres -d crm_core -W -c 'SELECT 1;'
   docker compose --env-file .env -f compose.yaml -f compose.caddy.yaml exec redis redis-cli --user имя_оператора --askpass PING
   ```
3. Если для версии CRM требуются системные миграции, примените их отдельной ручной процедурой и проверьте результат. Штатная инициализация PostgreSQL создаёт базу, а миграции выполняются отдельно от её запуска.
4. Запустите приложение, а затем Caddy в режиме A:

   ```sh
   docker compose --env-file .env -f compose.yaml -f compose.caddy.yaml up -d --pull never app
   docker compose --env-file .env -f compose.yaml -f compose.caddy.yaml up -d --pull never caddy
   ```

5. Проверьте HTTP через выбранный прокси. Для текущего минимального Backend ответ `404` на `GET /` подтверждает достижимость сервера. Прикладные подключения к PostgreSQL и Redis появятся после реализации соответствующих модулей.

В режиме A остановите Caddy, затем остановите `app` и хранилища:

```sh
docker compose --env-file .env -f compose.yaml -f compose.caddy.yaml stop caddy
docker compose --env-file .env -f compose.yaml -f compose.caddy.yaml stop app
docker compose --env-file .env -f compose.yaml -f compose.caddy.yaml stop redis postgres
```

Node.js получает `SIGTERM` напрямую. Приложению отведено 10 секунд на штатное завершение. После перезагрузки сервера повторите ручной запуск. Именованный `postgres-data` сохраняется при остановке и пересоздании контейнеров того же проекта. Томы Caddy сохраняют конфигурацию и данные TLS. Не используйте `docker compose down -v` без отдельного подтверждения удаления данных и проверки принадлежности ресурсов. Redis хранит данные в памяти. При его перезапуске кеш и состояние очередей теряются.
