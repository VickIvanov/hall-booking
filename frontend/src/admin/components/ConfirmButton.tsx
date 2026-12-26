import { useState, type ReactNode } from 'react';
import { Button, Group, Modal, Stack, Text, type ButtonProps } from '@mantine/core';

/** Button that asks for confirmation in a modal before running `onConfirm`. */
export function ConfirmButton({
  title,
  message,
  confirmLabel = 'Подтвердить',
  confirmColor = 'red',
  onConfirm,
  children,
  ...buttonProps
}: ButtonProps & {
  title: string;
  message?: ReactNode;
  confirmLabel?: string;
  confirmColor?: string;
  onConfirm: () => unknown;
  children: ReactNode;
}) {
  const [opened, setOpened] = useState(false);
  return (
    <>
      <Button {...buttonProps} onClick={() => setOpened(true)}>
        {children}
      </Button>
      <Modal opened={opened} onClose={() => setOpened(false)} title={title} centered>
        <Stack>
          {message && (typeof message === 'string' ? <Text size="sm">{message}</Text> : message)}
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setOpened(false)}>
              Отмена
            </Button>
            <Button
              color={confirmColor}
              onClick={() => {
                setOpened(false);
                void onConfirm();
              }}
            >
              {confirmLabel}
            </Button>
          </Group>
        </Stack>
      </Modal>
    </>
  );
}
