import { notifications } from '@mantine/notifications';

export const notifySuccess = (message: string, title?: string) =>
  notifications.show({ color: 'teal', title, message });

export const notifyError = (message: string, title = 'Ошибка') =>
  notifications.show({ color: 'red', title, message });
