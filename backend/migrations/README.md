# Системные миграции PostgreSQL

Ручная процедура администратора описана в [инструкции PostgreSQL](../../docs/POSTGRESQL-MIGRATIONS.md). Каталог входит в отдельный комплект поставки.

- [manifest.tsv](manifest.tsv) задаёт версию формата, последний ID и SHA-256 каждого SQL-файла.
- [render-plan.sh](render-plan.sh) проверяет комплект и выводит план для psql в stdout. Запускайте через Bash с одним из режимов: bootstrap, check или apply.
- [validate-roles.sql](validate-roles.sql) содержит проверки владельцев и эффективных полномочий для плана.
- [sql/000000__prepare_migration_history.sql](sql/000000__prepare_migration_history.sql) подготавливает роли, схемы и историю без прикладных таблиц.
