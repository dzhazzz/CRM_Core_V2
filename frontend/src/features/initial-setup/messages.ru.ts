import type { ErrorCode } from './setup-api';
import type { Errors, FormField } from './setup-validation';

export const labels: Record<FormField, string> = {
  login: 'Логин', email: 'E-mail', password: 'Пароль', firstName: 'Имя', lastName: 'Фамилия',
  middleName: 'Отчество', position: 'Должность', phone: 'Телефон', telegram: 'Telegram',
  whatsapp: 'WhatsApp', max: 'MAX', avatar: 'Аватар',
  companyName: 'Название компании', language: 'Язык', baseCurrency: 'Основная валюта', timeZone: 'Часовой пояс',
};

export const hints: Partial<Record<FormField, string>> = {
  login: 'От 3 до 64 символов: строчные латинские буквы, цифры, точка, дефис и подчёркивание. Начните с буквы или цифры.',
  password: 'От 15 до 128 символов. Пробелы в начале и конце входят в пароль.',
  companyName: 'До 200 символов.',
};

export function fieldMessage(field: FormField, code: NonNullable<Errors[FormField]>): string {
  switch (code) {
    case 'required': return 'Заполните это поле.';
    case 'invalid_type': return 'Проверьте значение поля.';
    case 'invalid_character': return 'В значении есть недопустимые символы.';
    case 'invalid_format':
      switch (field) {
        case 'login': return 'Проверьте формат логина.';
        case 'email': return 'Введите E-mail в формате имя@домен.';
        case 'phone': return 'Проверьте номер и выбранный телефонный код. Не более 15 цифр вместе с кодом.';
        case 'avatar': return 'Сервер не принял изображение или область кадрирования. Выберите изображение заново.';
        default: return 'Проверьте формат значения.';
      }
    case 'unsupported_value': return 'Выберите доступное значение из списка.';
    case 'invalid_length':
      switch (field) {
        case 'login': return 'Введите от 3 до 64 символов.';
        case 'password': return 'Введите от 15 до 128 символов, не более 512 байт в UTF-8.';
        case 'email': return 'Длина E-mail после обработки сервером должна быть не более 254 символов.';
        case 'firstName':
        case 'lastName':
        case 'middleName':
        case 'position': return 'Введите не более 100 символов.';
        case 'avatar': return 'Выберите изображение размером до 5 МБ.';
        case 'companyName': return 'Введите от 1 до 200 символов.';
        default: return 'Проверьте длину значения.';
      }
  }
}

export const errorMessages: Record<ErrorCode, string> = {
  invalid_request: 'Сервер отклонил запрос настройки.',
  invalid_json: 'Сервер не смог прочитать данные формы.',
  duplicate_field: 'Сервер обнаружил повторяющиеся поля.',
  setup_request_rejected: 'Откройте CRM по её основному адресу и повторите действие.',
  request_timeout: 'Сервер не успел получить данные формы.',
  setup_completed: 'CRM уже настроена.',
  payload_too_large: 'Данные формы превышают допустимый размер.',
  unsupported_media_type: 'Сервер не принял формат данных формы.',
  validation_failed: 'Проверьте введённые данные.',
  setup_busy: 'Сейчас выполняется другая попытка настройки. Подождите и при необходимости повторите действие вручную.',
  setup_state_invalid: 'Состояние установки требует проверки администратором сервера.',
  setup_failed: 'Завершить настройку не удалось. При повторной ошибке обратитесь к администратору сервера.',
  database_unavailable: 'База данных временно недоступна.',
  setup_lock_timeout: 'Сервер ожидает завершения другой операции. Повторите действие вручную позже.',
  setup_outcome_unknown: 'Сервер не смог подтвердить результат настройки.',
  unverified_response: 'Не удалось получить подтверждённый ответ сервера.',
};
