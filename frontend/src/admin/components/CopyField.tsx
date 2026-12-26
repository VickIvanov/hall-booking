import { ActionIcon, CopyButton, TextInput, Tooltip, type TextInputProps } from '@mantine/core';
import { IconCheck, IconCopy } from '@tabler/icons-react';

/** Read-only value with a copy button. */
export function CopyField({
  value,
  ...rest
}: Omit<TextInputProps, 'value' | 'readOnly'> & { value: string }) {
  return (
    <TextInput
      {...rest}
      value={value}
      readOnly
      onFocus={(e) => e.currentTarget.select()}
      styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
      rightSection={
        <CopyButton value={value} timeout={1500}>
          {({ copied, copy }) => (
            <Tooltip label={copied ? 'Скопировано' : 'Скопировать'} withArrow>
              <ActionIcon
                variant="subtle"
                color={copied ? 'teal' : 'gray'}
                onClick={copy}
                aria-label="Скопировать"
              >
                {copied ? <IconCheck size={16} /> : <IconCopy size={16} />}
              </ActionIcon>
            </Tooltip>
          )}
        </CopyButton>
      }
    />
  );
}

/** Multi-line code with a copy button. */
export function CodeBlock({ code, label }: { code: string; label?: string }) {
  return (
    <div style={{ position: 'relative' }}>
      {label && (
        <div style={{ fontSize: 12, color: 'var(--mantine-color-dimmed)', marginBottom: 4 }}>{label}</div>
      )}
      <pre
        style={{
          margin: 0,
          padding: '12px 44px 12px 12px',
          background: 'var(--mantine-color-dark-8)',
          color: 'var(--mantine-color-gray-2)',
          borderRadius: 8,
          fontSize: 12,
          lineHeight: 1.5,
          overflowX: 'auto',
          whiteSpace: 'pre',
        }}
      >
        {code}
      </pre>
      <CopyButton value={code} timeout={1500}>
        {({ copied, copy }) => (
          <ActionIcon
            variant="filled"
            color={copied ? 'teal' : 'dark'}
            onClick={copy}
            aria-label="Скопировать код"
            style={{ position: 'absolute', top: label ? 26 : 6, right: 6 }}
          >
            {copied ? <IconCheck size={16} /> : <IconCopy size={16} />}
          </ActionIcon>
        )}
      </CopyButton>
    </div>
  );
}
