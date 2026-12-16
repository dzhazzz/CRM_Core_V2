# DDE-01 — первый этап Dynamic Data Engine

**Статус:** согласована физическая схема и последовательность этапов (DEC-499–516, 2026-12-16). Реализация и приёмка не завершены. Контракт Backend, включая авторизацию, согласуется отдельно. Источники: [реестр DDE-01](DECISION-REGISTER-DDE-01.md), [ADR-0003](adr/ADR-0003-HYBRID-DATA-STORAGE.md), [ADR-0008](adr/ADR-0008-DYNAMIC-DATA-ENGINE.md), [FIELD-01-SPEC](FIELD-01-SPEC.md).

## 1. PostgreSQL

### 1.1. Миграция

DEC-515. Новая миграция `000010__dynamic_data_records.sql` от crm_owner в штатном комплекте [POSTGRESQL-MIGRATIONS.md](POSTGRESQL-MIGRATIONS.md). Добавить запись SHA-256 в манифест, last_id = 000010. SQL и записи манифеста 000000–000009 неизменны. Сохранять существующие данные, идентификаторы и историю миграций. Backend схемы 9 не предназначен для схемы 10; согласование совместимого Backend относится к DDE-01-B.

### 1.2. Счётчик

DEC-145–149, DEC-500. В crm.entities добавить `last_record_id integer NOT NULL DEFAULT 0 CHECK (last_record_id >= 0)`. При создании записи увеличивать в той же транзакции, при откате откатывать; первый ID 1, верхний предел 2147483647. Не переиспользовать зафиксированные ID и не уменьшать счётчик.

### 1.3. Таблицы

DEC-499, DEC-501–508. Единая таблица crm.entity_records, первичный ключ (entity_id, id); ID положительный INTEGER (DEC-148). Установить ограничения PostgreSQL, обеспечивающие точную матрицу состояний DEC-503.

| Столбец | Тип | live | deleted | purged |
|---|---|---|---|---|
| entity_id | uuid | NOT NULL | NOT NULL | NOT NULL |
| id | integer | NOT NULL | NOT NULL | NOT NULL |
| state | text | live | deleted | purged |
| created_at | timestamptz | NOT NULL | NOT NULL | NULL |
| updated_at | timestamptz | NOT NULL | NOT NULL | NULL |
| created_by | uuid | NOT NULL | NOT NULL | NULL |
| updated_by | uuid | NOT NULL | NOT NULL | NULL |
| deleted_at | timestamptz | NULL | NOT NULL | NULL |
| deleted_by | uuid | NULL | NOT NULL | NULL |
| field_values | jsonb | JSON-объект, NOT NULL | JSON-объект, NOT NULL | SQL NULL |

state NOT NULL; допустимы только три указанных состояния. CHECK должен исключать ошибочные комбинации, в том числе SQL NULL и JSON null в field_values для live/deleted. Не добавлять version.

crm.entity_record_assignees: entity_id uuid, record_id integer, user_id uuid; все NOT NULL (составной PK из трёх столбцов в указанном порядке).

| Внешний ключ | ON DELETE |
|---|---|
| entity_records.entity_id → crm.entities.id | RESTRICT |
| entity_records.created_by → crm.users.id | RESTRICT |
| entity_records.updated_by → crm.users.id | RESTRICT |
| entity_records.deleted_by → crm.users.id | RESTRICT |
| entity_record_assignees.(entity_id, record_id) → entity_records.(entity_id, id) | CASCADE |
| entity_record_assignees.user_id → crm.users.id | RESTRICT |

Непустой состав ответственных для существующих записей проверяет Backend транзакционно по DEC-507, без дополнительных триггеров. При окончательном удалении назначения удаляются явно; реализация этой операции отложена.

### 1.4. Индексы и полномочия

DEC-509–510. Только индексы первичных ключей обеих новых таблиц и B-tree (user_id, entity_id, record_id) для назначений. Дополнительные индексы — при появлении соответствующих запросов и по результатам испытаний.

Владелец новых таблиц crm_owner. Столбцовые права crm_app:

| Таблица | SELECT | INSERT | UPDATE | DELETE |
|---|---|---|---|---|
| crm.entity_records | все | все | state, updated_at, updated_by, deleted_at, deleted_by, field_values | на таблицу |
| crm.entity_record_assignees | все | все | нет | на таблицу |

Для нового столбца crm.entities.last_record_id добавить SELECT и UPDATE, без добавления INSERT; остальные существующие права сохраняются. PUBLIC не получает прав на новые объекты. Сохранять ограничения эффективных полномочий, включая отсутствие TRUNCATE, DDL, TRIGGER, REFERENCES и GRANT OPTION. Дополнительные права для очистки неизменяемых системных атрибутов при окончательном удалении согласуются вместе с корзиной.

## 2. Требования к последующему Backend

DEC-504–505: ключи field_values — UUID принадлежащих сущности пользовательских полей; отсутствующие значения не хранить, пустой объект при отсутствии заполненных значений. Нормализация и валидация строки по DEC-424–430, DEC-477, DEC-484; правила defaultValue и обязательности по DEC-420–421. Для частичного обновления отсутствие параметра означает отсутствие изменения, явный null — очистку с проверкой обязательности.

DEC-507, DEC-511–512: транзакционная проверка назначений и единый порядок блокировок пользователей в порядке UUID → сессии → сущности → изменяемой записи. READ COMMITTED. Проверять актуальные метаданные под блокировкой сущности; чтение не требует этой блокировки. Применять действующие правила сессий и серверной авторизации. Конкретный API и полномочия ещё не согласованы.

DEC-508: удаление сущности разрешено только без live/deleted записей и внешних зависимостей; явно удалить purged записи и сущность в одной транзакции. Не реализовывать удаление динамических записей в этом этапе.

DEC-513–514 и DEC-422: при удалении пользовательского поля атомарно удалить его значения в обычных записях и корзине, реализованные зависимости и метаданные. Не изменять updated_at/updated_by и не создавать новых событий изменения отдельных записей. DEC-428, DEC-468, DEC-477, DEC-484 и FIELD-01-SPEC определяют проверку перехода в однострочный режим; отдельного решения по способу SQL/TypeScript не требуется. Вопрос №17 снят как не требующий отдельного согласования.

## 3. Последовательность и границы

DEC-516:

1. DDE-01-DB — миграция и отдельная приёмка PostgreSQL.
2. DDE-01-B — создание, чтение, редактирование записей, ответственные, интеграция с конструкторами сущностей и полей; отдельная приёмка Backend после согласования его контракта.
3. DDE-01-QA — комплексная независимая приёмка.

Не включать Frontend записей, представления, иные типы полей кроме «Строка», таймлайн, корзину и операции удаления/восстановления записей, новую модель пользовательских полномочий.

Документ не является разрешением на применение миграции к клиентским базам, выпуск кода или образов.
