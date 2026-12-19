# Развёртывание CRM через Docker Compose

Этот Compose-комплект включает CRM Application (Backend и Frontend), PostgreSQL, Redis и File Storage, а в режиме A также Caddy. Backend [DDE-01](../docs/DDE-01-SPEC.md) требует точную схему 10. Для предыдущих выпусков используйте совместимые образы и соответствующий комплект миграций.

Комплект DDE-01 принят на Docker Desktop Linux/AMD64. Публикация исходников не выпускает production-образы или архив миграций. До эксплуатационной приёмки на самостоятельном Linux/AMD64 используйте только фиктивный сервисный секрет. Проверка File Storage, `volume.subpath`, POSIX-прав, ротации и полного стека на целевой платформе остаётся обязательной. [Результаты DDE-01-QA01](../docs/DDE-01-SPEC.md#26-результаты-приёмки).

Целевая среда — Ubuntu 24.04 LTS, Linux AMD64, Docker Engine 28.0.0 или новее и Docker Compose Plugin 2.33.1 или новее. Проверьте версии команды Docker и плагина перед запуском. Compose использует `gw_priority`, чтобы CRM выходила во внешнюю сеть через `edge`.

## Подготовка

Для локальной работы выполняйте команды Compose из `deploy/`. Для клиентской установки разместите содержимое `deploy/` в `/opt/crm-core/` и выполняйте команды из этого каталога.

| Окружение | Аргументы Compose | `CRM_APP_IMAGE` | `CRM_FILE_STORAGE_IMAGE` |
| --- | --- | --- | --- |
| Разработка | `-p crm-core-dev --env-file .env.dev` | `crm-core-v2:dev` | `crm-core-file-storage:dev` |
| Тестирование | `-p crm-core-test --env-file .env.test` | `crm-core-v2:dev` | `crm-core-file-storage:dev` |
| Клиентская установка | `-p crm-core --env-file .env` | Фиксированный релизный тег GHCR | Фиксированный релизный тег GHCR |

1. Создайте файл окружения на основе `.env.example`. Укажите `CRM_APP_IMAGE` и `CRM_FILE_STORAGE_IMAGE` по таблице. Для каждого окружения один раз задайте собственный UUIDv4 в `CRM_INSTALLATION_ID`. При следующих запусках и пересоздании контейнеров сохраняйте имя проекта и UUID. Во всех командах для этого окружения используйте одну пару `-p` и `--env-file`, включая `config`, запуск, административные команды из связанных инструкций и остановку.
2. Подготовьте четыре файловых секрета PostgreSQL и Redis по [инструкции](secrets/README.md#проверка-прав-на-linux). Подготовка отдельного тома описана в [разделе File Storage](#подготовка-и-ручная-ротация-сервисного-секрета). Для разработки и тестирования храните файлы раздельно, например в `./secrets/dev/` и `./secrets/test/`. Во всех локальных файлах окружения явно задайте свои пути в `POSTGRES_BOOTSTRAP_PASSWORD_FILE`, `CRM_PG_SECRET_SOURCE`, `CRM_REDIS_SECRET_SOURCE` и `REDIS_ACL_FILE`. Пути отсчитываются от каталога базового Compose-файла. Файлы окружения и секреты храните вне Git. Для тестов используйте только базу и тома тестового проекта. `config/redis.conf` задаёт параметры Redis, а `caddy/Caddyfile` направляет запросы на `app:3000`.
3. До работы проверьте существующие Compose-проекты, контейнеры, образы, сети, тома и занятость портов. Сверьте метки `com.docker.compose.project`, `io.github.dzhazzz.crm-core.product` и `io.github.dzhazzz.crm-core.installation-id`. При совпадении владельца и пригодной конфигурации используйте существующие ресурсы. При несовпадении меток остановитесь до выяснения принадлежности. Если окружения работают одновременно, задайте непересекающиеся опубликованные порты выбранных прокси через `CRM_HOST_PORT` или `CADDY_HTTP_PORT` и `CADDY_HTTPS_PORT`. После работы повторите инвентаризацию согласно [правилам Codex](../docs/CODEX-WORKFLOW.md#работа-с-docker).

### Образы CRM Application и File Storage

В разработке и тестировании повторно используйте имеющийся `crm-core-v2:dev`, если он собран из нужной версии исходников. При отсутствии образа или изменении входов сборки выполните из корня репозитория:

```sh
docker build --platform linux/amd64 --tag crm-core-v2:dev .
docker image inspect --format '{{.Id}}' crm-core-v2:dev
```

Сохраняйте Build Cache и записывайте ID использованного образа в отчёт. Оба локальных окружения используют один тег. Запущенный или остановленный контейнер сохраняет образ, с которым был создан. При новом ID образа согласуйте пересоздание только контейнера `app` нужного проекта с сохранением томов.

После DDE-01-QA01 локальный тег `crm-core-v2:dev` указывает на испытанный образ `sha256:2e56896b5ca92d94958ead031044d14be9c05f2286e98dbabf266c134d3d1552`. Исходный остановленный контейнер `crm-core-test-app-1` сохраняет прежний ID образа `sha256:d3ba62c351631f4a1a83cabeb904d2df2247fe4a5efe3ad129c120601882b1a2`; вернуть тег прежнему ID после сборки не удалось. Временные контейнеры, тома и тестовые секреты QA01 удалены. Существующие контейнеры и тома сохранены.

Для локального File Storage повторно используйте `crm-core-file-storage:dev`, если он собран из нужной версии исходников. При необходимости пересоберите его из корня репозитория.

```sh
docker build --platform linux/amd64 --tag crm-core-file-storage:dev ./file-storage
docker image inspect --format '{{.Id}}' crm-core-file-storage:dev
```

Для клиентской установки задайте фиксированные релизные теги обоих образов из приватного GHCR. Авторизуйтесь на хосте с правом чтения через Docker Credential Helper с отдельным `pass + GPG`, как описано в [инструкции установки](../docs/INSTALLATION.md). Вручную загрузите готовые образы перед запуском с `--pull never`.

## Локальный запуск Docker-тестов

Процедура предназначена для рабочей копии на хосте разработки. Подготовьте `deploy/.env.test`, отдельные файлы секретов в `deploy/secrets/test/` и заранее запустите `crm-core-test` с нужным дополнением Compose. Используйте `crm-core-v2:dev` вместе с `crm-core-file-storage:dev` и примените миграции тестовой базы вручную. Согласуйте версию схемы с выбранным Backend и набором тестов. Ниже описаны наборы опубликованного Runner. Контейнер Runner не получает сеть `files` или сервисный том секрета. База приложения должна отличаться от служебной базы `postgres` и тестовых шаблонов. Скрипт сверяет локальный Docker-контекст, явный UUIDv4, метки, фактические ID образов, сети, тома и подключения. Он использует подходящий запущенный стек. Подготовка стека, сборка образа и применение миграций выполняются отдельно.

Шаблоны и режимы Runner с контрактом схемы `000002` ниже относятся к прежнему комплекту. Адаптация этапа 5.3.1 не входит в эту публикацию. Принятая проверка Initial Setup, Auth и списка на схеме 4 выполнялась штатным интеграционным набором на отдельном PostgreSQL 17.12.

Из корня репозитория, с Node.js версии проекта, укажите локальный контекст и UUIDv4 тестового окружения. Пример для PowerShell:

```powershell
node tools/docker-tests/run.mjs --context desktop-linux --installation-id $env:TEST_INSTALLATION_ID --suite frontend
```

| `--suite` | Что запускается |
| --- | --- |
| `frontend` | HTTP-проверки через адрес приложения в тестовой сети. При `--proxy caddy` запросы идут через Caddy, запущенный с `CRM_DOMAIN=http://caddy`. |
| `browser` | Playwright на тестовом хосте через проверенный loopback-порт тестового приложения. Требует установленных devDependencies и браузеров Playwright. Использует режим `external-proxy`. |
| `connections` | Проверки подключений Backend к тестовым PostgreSQL и Redis. |
| `schema` | Проверки запуска на временных копиях. Заранее подготовьте шаблоны `crm_test_bootstrap` с историей до `000000` и `crm_test_template` с историей до `000002`. Оставьте шаблоны без активных соединений. |
| `setup` | Проверка первоначальной настройки через прямой HTTP-вход изолированного процесса Backend. Скрипт создаёт временную базу `crm_test_setup_run` из чистого `crm_test_template`. Проверка всех трёх HTTP-входов одновременно требует отдельного тестового прогона. |
| `auth` | Проверка входа с паролем веб-мастера, сессий и HTTP-защиты на отдельной копии чистого шаблона `crm_test_template` версии `000002`. Использует внутренний HTTP, browser-facing Origin передаётся отдельно. |
| `recovery` | Проверка восстановления соединений после остановки тестовых PostgreSQL и Redis. Запускайте только с явным разрешением на прерывание сервисов и флагом `--allow-interruption`. Скрипт восстанавливает исходно запущенные контейнеры после успеха, ошибки или `Ctrl+C`. |

Значение `--proxy` по умолчанию — `external-proxy`. Если тестовый стек уже запущен с Caddy, передайте `--proxy caddy`. Для `schema`, `setup` и `auth` используйте только шаблоны выделенного тестового PostgreSQL. В одном кластере штатный bootstrap создаёт общие роли один раз. После него можно клонировать базу на `000000` и вручную применить следующие миграции к копии. Проверьте настройки и права уровня базы для используемых копий.

На одном хосте процедура выполняет по одному прогону на Docker Engine. Контейнер тестов подключается к сетям проверенного проекта, использует текущий локальный образ и не получает Docker Socket. При завершении скрипт убирает свой контейнер и повторяет инвентаризацию. Постоянные тома, образы и Build Cache сохраняются.

После аварийного завершения проверьте путь состояния, указанный в ошибке следующего запуска. В `owner.json` записаны PID, контекст, UUID и ID прогона. Если прогон остановил хранилища, в `services.json` записаны ID контейнеров для восстановления. Убедитесь, что прежний процесс завершён, сверьте метки и восстановите только его тестовые сервисы. Проверьте оставшийся `crm-core-test-runner` и временные базы `crm_test_setup_run` или `crm_startup_…`. Удаляйте их только после подтверждения принадлежности и разрешения на очистку. Затем снимите блокировку, удалив каталог состояния. При несовпадении меток оставьте ресурсы до выяснения принадлежности.

## Выбор Reverse Proxy

Используйте `compose.yaml` с **одним** дополнением. Одновременное применение обоих дополнений запрещено.

В обоих режимах задайте `CRM_PUBLIC_ORIGIN` в файле окружения. Это канонический внешний HTTPS-origin CRM, который видит браузер, без завершающего слеша. При нестандартном внешнем порте включите его в значение. В режиме Caddy origin должен соответствовать настроенному имени и внешнему HTTPS-порту. В режиме External Proxy укажите адрес этого прокси, например `https://crm.example.test`. Для внутреннего HTTP-теста, который задаёт Origin явно, допустимо тестовое значение `https://crm.example.test`. См. [правила транспорта Auth API](../docs/AUTHENTICATION-SPEC.md#4-cookie-csrf-и-транспорт).

| Режим | Дополнение | Доступ |
|---|---|---|
| A — собственный Caddy | `compose.caddy.yaml` | Caddy публикует TCP 80/443 и принимает внешний трафик. `app` доступен Caddy в сети `edge`. Для публичного TLS укажите домен и обеспечьте достижимость портов для ACME. При изменении хостовых портов отдельно проверьте условия TLS и перенаправления. |
| B — существующий Reverse Proxy | `compose.external-proxy.yaml` | `app` публикуется на `127.0.0.1:${CRM_HOST_PORT}` хоста. По умолчанию порт 3000. Для сценария нужен уже настроенный upstream на этом адресе. Caddy в состав режима B не входит. |

Для HTTP/1.1 Caddy отправляет клиенту `Connection: close` на перечисленных ниже маршрутах. Это позволяет доставить ранний отказ или таймаут Backend, пока клиент ещё передаёт тело запроса. Соединение закрывается после ответа.

| Метод | Точный URI |
|---|---|
| POST | `/api/v1/auth/login` |
| POST | `/api/v1/initial-setup/complete` |
| POST | `/api/v1/users` |
| PATCH | `/api/v1/users/:userId` |
| PATCH | `/api/v1/users/:userId/status` |
| POST | `/api/v1/users/:userId/password-reset` |
| PUT | `/api/v1/users/:userId/avatar` |
| POST | `/api/v1/entities/:entityId/fields` |
| PATCH | `/api/v1/entities/:entityId/fields/:fieldId` |
| POST | `/api/v1/entities/:entityId/records` |
| PATCH | `/api/v1/entities/:entityId/records/:recordId` |

Сопоставление требует точного метода и URI без query-параметров и завершающего слеша. `:userId` — канонический UUID в нижнем регистре, `:entityId` и `:fieldId` — канонические UUIDv4 в нижнем регистре. `:recordId` — десятичное целое от 1 до 2147483647 без ведущих нулей. Правила из [Caddyfile](caddy/Caddyfile) применяются только к указанным маршрутам по HTTP/1.1.

В режиме External Proxy передавайте тело потоком, доставляйте ранние ответы Backend при незавершённой передаче тела и отключите автоматические повторы перечисленных запросов и `DELETE /api/v1/entities/:entityId/fields/:fieldId`. См. [транспорт FIELD-01](../docs/FIELD-01-SPEC.md#2-http-api) и [DDE-01](../docs/DDE-01-SPEC.md#24-http-dto-и-ресурсы).

Для Auth API в режиме External Proxy передавайте запросы на Backend без перенаправления и повторной отправки. Отключите кэширование и подмену Auth-ответов. Если Backend отправляет `Set-Cookie`, передавайте его браузеру в финальном блоке заголовков ответа. Frontend использует финальные заголовки ожидаемого Auth POST для последующей сверки сессии под той же блокировкой. См. [DEC-113](../docs/decision/DECISION-REGISTER.md#dec-113--критерий-снятия-pending-после-auth-post) и [протокол координации Auth](../docs/AUTHENTICATION-SPEC.md#межвкладочная-координация-dec-111).

Прокси из другого Docker-контейнера не получит доступ к хостовому loopback по этой схеме. Для такого прокси потребуется отдельно согласованное сетевое подключение. В обоих режимах PostgreSQL и Redis остаются без публикации портов в сети `data`. При переходе из A в B сначала остановите и удалите контейнер Caddy текущей установки, проверив его метки. Сохраните тома Caddy.

Примеры ниже используют клиентскую пару `-p crm-core --env-file .env`. Для разработки и тестирования подставляйте соответствующую пару из таблицы во все команды.

Проверка итоговой конфигурации режима A:

```sh
docker compose -p crm-core --env-file .env -f compose.yaml -f compose.caddy.yaml config
```

Проверка итоговой конфигурации режима B:

```sh
docker compose -p crm-core --env-file .env -f compose.yaml -f compose.external-proxy.yaml config
```

Сверьте проект, сети, тома, метки и порты. Для проверки образов повторите команду с `config --images`. Переменные `CRM_APP_IMAGE` и `CRM_FILE_STORAGE_IMAGE` из оболочки могут переопределять значения из файла окружения. Перед клиентским запуском сверьте оба фиксированных релизных тега GHCR. В A ожидаются только порты Caddy. В B ожидается только loopback-публикация `app`. У постоянных сервисов должна быть политика `restart: "no"`.

## File Storage

File Storage слушает `file-storage:3400` во внутренней сети `files`, общей только для `app` и `file-storage`. Порт на хосте не публикуется. Существующие подключения `app` к `data` и `edge` сохраняются. Сеть `data` обслуживает PostgreSQL и Redis, а `edge` обеспечивает связь с Reverse Proxy. Браузер обращается к файлам через Backend.

Том `files-data` драйвера `local` подключён с правом записи только к `file-storage` в `/var/lib/crm-files`. При первом подключении пустого тома Docker копирует подготовленные в образе каталоги `tmp` и `objects`. Именованный том сохраняется при пересоздании контейнера. Сервис работает от `10501:10501` с корневой файловой системой read-only, `cap_drop: [ALL]`, `no-new-privileges` и лимитами 1 vCPU, 512 МиБ памяти, 64 PID. На завершение отведено 15 секунд.

Том `file-storage-secret` драйвера `local` хранит отдельный файл `crm-file-storage-token` с владельцем `0:10501` и режимом `0440`. Оба потребителя получают тот же файл в `/run/secrets/crm-file-storage-token` через read-only `volume.subpath` с `nocopy: true`. Файл должен существовать до создания контейнеров. Четыре файловых секрета PostgreSQL и Redis подготавливаются по своей инструкции. [Правила File Storage](../docs/FILE-STORAGE-SPEC.md#3-развёртывание) · [Хранение сервисного секрета](../docs/adr/ADR-0009-FILE-STORAGE-SECRET-VOLUME.md#2-принятое-решение)

### Подготовка и ручная ротация сервисного секрета

Команды выполняет администратор на хосте в POSIX shell. До приёмки процедуры на целевом Linux/AMD64 используйте их только в согласованных изолированных испытаниях с фиктивными секретами. При расхождении конфигурации или ошибке остановите процедуру.

```sh
context=$(docker context show)
docker context inspect "$context" --format '{{.Name}} {{.Endpoints.docker.Host}}'

project=crm-core
env_file=.env
proxy=compose.caddy.yaml
image='<значение CRM_FILE_STORAGE_IMAGE>'
installation_id='<значение CRM_INSTALLATION_ID>'
volume="$project"_file-storage-secret

d() { docker --context "$context" "$@"; }
compose() { d compose -p "$project" --env-file "$env_file" -f compose.yaml -f "$proxy" "$@"; }

compose config --images
image_id=$(d image inspect "$image" --format '{{.Id}}')
d image inspect "$image_id" --format '{{.Id}} {{.Os}}/{{.Architecture}}'
compose ps -a app file-storage
```

Для режима B задайте `proxy=compose.external-proxy.yaml`. Подтвердите контекст и адрес Engine. Сверьте тег с итоговым Compose и платформу с `linux/amd64`. Если контейнер File Storage существует, проверьте его метки и сверьте его `.Image` через `d inspect --format '{{.Image}}' <ID-контейнера>` с `image_id`.

Для чистой установки создайте том только после проверки, что ожидаемое имя свободно. При ротации используйте существующий том.

```sh
d volume create --driver local \
  --label "com.docker.compose.project=$project" \
  --label com.docker.compose.volume=file-storage-secret \
  --label io.github.dzhazzz.crm-core.product=crm-core-v2 \
  --label "io.github.dzhazzz.crm-core.installation-id=$installation_id" \
  "$volume"
```

Перед вызовом помощника сверьте имя, стандартный драйвер `local` без дополнительных опций и все четыре метки. Каталог тома должен принадлежать UID 0, давать владельцу чтение, запись и поиск и запрещать запись группе и остальным. Для каталога с наследованием GID проверьте, что файл получит группу 10501.

```sh
d volume inspect "$volume" --format '{{.Name}} {{.Driver}} {{json .Options}} {{json .Labels}}'
```

При ротации прекратите приём новых запросов и дождитесь завершения текущих операций. Остановите сначала `app`, затем `file-storage`. При первичной подготовке убедитесь, что оба потребителя отсутствуют или остановлены. У существующих контейнеров сверьте метки проекта и Installation ID. Последняя команда должна вернуть пустой список.

```sh
compose stop app
compose stop file-storage
compose ps -a app file-storage
d ps --filter "volume=$volume" --format '{{.ID}} {{.Names}} {{.Status}}'
```

Помощник в образе File Storage запускается через Node.js. Вызовите `file_storage_secret_admin prepare` для первичной подготовки или `file_storage_secret_admin rotate` для ручной ротации. `prepare` отклоняет занятый целевой путь, `rotate` проверяет существующий файл и его метаданные. При успехе помощник возвращает код 0 и `secret_prepared` или `secret_rotated`. Он генерирует значение внутри контейнера и записывает файл атомарно. Секрет через команду, окружение, stdin и журналы не передаётся.

```sh
file_storage_secret_admin() {
  d volume inspect "$volume" >/dev/null || return 1
  d run --rm --pull never --platform linux/amd64 \
    --user 0:10501 --read-only --cap-drop ALL \
    --security-opt no-new-privileges=true --network none \
    --mount "type=volume,source=$volume,target=/secret-volume,volume-nocopy" \
    --entrypoint node "$image_id" /app/dist/secret-admin.js secret "$1"
}
```

После успеха запустите File Storage и сверьте ID его образа. Проверка готовности выполняется вручную из контейнера. Node.js читает файл секрета и отправляет Bearer-запрос `GET /internal/v1/health/ready` по loopback. Ожидается HTTP `204`. Проверка выводит статус или фиксированный код ошибки, без тела ответа и значения секрета.

```sh
compose up -d --pull never --no-deps --force-recreate file-storage
d inspect --format '{{.Image}}' "$(compose ps -q file-storage)"

file_storage_ready() {
  compose exec -T "$1" node --input-type=module -e '
    import { readFileSync } from "node:fs";
    try {
      const token = readFileSync("/run/secrets/crm-file-storage-token", "utf8");
      const response = await fetch("http://" + process.argv[1] + ":3400/internal/v1/health/ready", {
        headers: { Authorization: "Bearer " + token },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      console.log(response.status);
      if (response.status !== 204) process.exitCode = 1;
    } catch {
      console.error("file_storage_readiness_failed");
      process.exitCode = 1;
    }
  ' -- "$2"
}

file_storage_ready file-storage 127.0.0.1
```

После `204` запустите Backend при готовых PostgreSQL и Redis. При ротации пересоздайте оба контейнера, чтобы они заново подключили заменённый файл через `volume.subpath` и прочитали его при старте. Используйте те же проект, Installation ID, Reverse Proxy и тома.

```sh
compose up -d --pull never --no-deps --force-recreate app
file_storage_ready app file-storage
```

Вторая команда проверяет сеть и авторизованный запрос из контейнера `app`. Для приёмки взаимодействия через код Backend требуется прикладная операция. На чистой изолированной базе схемы 6 завершите веб-мастер с аватаром и подтвердите публикацию файла и соответствие метаданных. На уже настроенной тестовой CRM после ротации используйте отдельно согласованную проверку DEC-084, если подготовлен существующий тестовый аватар. Опубликованный Backend схемы `000002` не выполняет эту прикладную операцию. [DEC-084](../docs/decision/DECISION-REGISTER.md#dec-084--временный-read-only-интеграционный-тест-backend--file-storage-после-ротации)

При ошибке или неоднозначном результате оставьте оба сервиса остановленными до ручного восстановления. Если один уже запущен, остановите потребителей в порядке `app`, затем `file-storage`. При `secret_outcome_unknown`, `secret_cleanup_failed` или оставшейся блокировке не повторяйте операцию вслепую. Проверьте принадлежность тома, завершение помощника и метаданные целевого и служебных объектов без вывода содержимого секрета. Автоматический откат не предусмотрен.

## Политика журналирования PostgreSQL

Общий `compose.yaml` передаёт штатному серверу PostgreSQL параметры `log_error_verbosity=TERSE`, `log_statement=none`, `log_parameter_max_length=0` и `log_parameter_max_length_on_error=0`. Они применяются в обоих режимах Reverse Proxy при запуске с новым или существующим томом. Основные сообщения об ошибках сохраняются, а расширенная диагностика, включая `DETAIL`, недоступна. Порядок не требует изменения настроек из Backend.

Для существующей установки в окне обслуживания проверьте принадлежность контейнера и тома. Используйте прежнюю пару `-p` и `--env-file` и то же дополнение Reverse Proxy. Пересоздайте только контейнер PostgreSQL с сохранением тома. Пример для режима A:

```sh
docker compose -p crm-core --env-file .env -f compose.yaml -f compose.caddy.yaml up -d --pull never --no-deps --force-recreate postgres
```

В режиме B используйте `compose.external-proxy.yaml`. После запуска проверьте подключение к целевой базе и значения всех четырёх параметров через `SHOW`. Ожидаются `terse`, `none`, `0` и `0` соответственно.

## Ручной запуск и остановка

Пример команд для режима A. Для режима B подставляйте `compose.external-proxy.yaml` вместо `compose.caddy.yaml` и пропускайте операции с Caddy.

1. Запустите хранилища из уже загруженных образов:

   ```sh
   docker compose -p crm-core --env-file .env -f compose.yaml -f compose.caddy.yaml up -d --pull never postgres redis
   ```

2. Проверьте фактические UID/GID основных процессов и доступность хранилищ. В командах подставьте выбранные имя БД и имя оператора Redis. `psql` и `redis-cli` запросят пароли интерактивно. Сверьте UID/GID с `id postgres` и `id redis` в соответствующих контейнерах. Проверка прав описана в [инструкции по секретам](secrets/README.md).

   ```sh
   docker compose -p crm-core --env-file .env -f compose.yaml -f compose.caddy.yaml exec postgres grep -E '^(Uid|Gid):' /proc/1/status
   docker compose -p crm-core --env-file .env -f compose.yaml -f compose.caddy.yaml exec redis grep -E '^(Uid|Gid):' /proc/1/status
   docker compose -p crm-core --env-file .env -f compose.yaml -f compose.caddy.yaml exec --user postgres postgres psql -h postgres -p 5432 -U postgres -d crm_core -W -c 'SELECT 1;'
   docker compose -p crm-core --env-file .env -f compose.yaml -f compose.caddy.yaml exec redis redis-cli --user имя_оператора --askpass PING
   ```
3. Подготовьте роль `crm_app` по [инструкции по секретам](secrets/README.md#ручная-подготовка-учётных-записей). Для чистой тестовой базы DDE-01 выполните `bootstrap`, настройте роль `crm_migrator` и вручную примените миграции по `000010`. Для совместимой настроенной базы на схеме 9 ожидается только `000010`. Перед запуском повторите `check` и подтвердите версию 10 без ожидающих миграций. Миграция `000003` допускает только чистую ненастроенную базу `000002`. Для клиентской базы требуется отдельно выпущенный совместимый комплект. [Процедура миграций](../docs/POSTGRESQL-MIGRATIONS.md#dde-01--комплект-миграций-схемы-10).
4. Подготовьте том секрета по [порядку для File Storage](#подготовка-и-ручная-ротация-сервисного-секрета), запустите File Storage и дождитесь HTTP `204` при ручной проверке. Затем запустите приложение, а после него Caddy в режиме A:

   ```sh
   docker compose -p crm-core --env-file .env -f compose.yaml -f compose.caddy.yaml up -d --pull never app
   docker compose -p crm-core --env-file .env -f compose.yaml -f compose.caddy.yaml up -d --pull never caddy
   ```

5. Проверьте HTTP через выбранный прокси. Запрос `GET /` возвращает `200` с HTML, а браузер после загрузки JS и CSS показывает первый шаг мастера или проверяет сессию настроенной CRM в зависимости от `GET /api/v1/initial-setup/status`. Если мастер не может подтвердить состояние, проверьте доступность Backend и базы по инструкции [первоначальной настройки](../docs/INSTALLATION.md#7-первоначальная-настройка-через-веб-мастер). HTML отдаётся с `Cache-Control: no-cache`, хешированные файлы под `/assets/` — с `public, max-age=31536000, immutable`. Если порт остался закрытым, сверьте целевую базу, результат ручного `check` и [диагностику запуска](../docs/INITIAL-SETUP-SCHEMA.md#полномочия-первого-администратора-и-версия-схемы). Временная недоступность Redis не блокирует HTTP. После восстановления Redis клиент повторит подключение, а успешный `PING` будет отмечен в журнале приложения.

Таймауты и размер пула можно переопределить в файле выбранного окружения переменными `CRM_PG_POOL_MAX`, `CRM_PG_CONNECTION_TIMEOUT_MS`, `CRM_PG_IDLE_TIMEOUT_MS`, `CRM_PG_STATEMENT_TIMEOUT_MS`, `CRM_PG_QUERY_TIMEOUT_MS` и `CRM_PG_STARTUP_TIMEOUT_MS`. Для Redis предусмотрены `CRM_REDIS_CONNECT_TIMEOUT_MS`, `CRM_REDIS_COMMAND_TIMEOUT_MS` и `CRM_REDIS_RECONNECT_MAX_DELAY_MS`. Все таймауты задаются в миллисекундах. HTTP-порт остаётся закрытым, если PostgreSQL не прошёл стартовую проверку. Отсутствующий или пустой файл обязательного секрета останавливает запуск до подключения.

В режиме A сначала остановите Caddy. Затем в обоих режимах остановите `app`, `file-storage` и хранилища:

```sh
docker compose -p crm-core --env-file .env -f compose.yaml -f compose.caddy.yaml stop caddy
docker compose -p crm-core --env-file .env -f compose.yaml -f compose.caddy.yaml stop app
docker compose -p crm-core --env-file .env -f compose.yaml -f compose.caddy.yaml stop file-storage
docker compose -p crm-core --env-file .env -f compose.yaml -f compose.caddy.yaml stop redis postgres
```

Node.js получает `SIGTERM` напрямую. Приложению отведено 10 секунд на штатное завершение. После перезагрузки сервера повторите ручной запуск. Именованные `postgres-data`, `files-data` и `file-storage-secret` сохраняются при остановке и пересоздании контейнеров того же проекта. Томы Caddy сохраняют конфигурацию и данные TLS. Не используйте `docker compose down -v` без отдельного подтверждения удаления данных и проверки принадлежности ресурсов. Redis хранит данные в памяти. При его перезапуске кеш и состояние очередей теряются.
