import { useState } from 'react';
import { Alert, Button, PinInput, Stack, Text, TextInput } from '@mantine/core';
import { useMutation } from '@tanstack/react-query';
import type { OtpVerifyResponse } from '@hb/shared';
import { authApi } from '../api/auth';
import { errorMessage, isApiError } from '../api/client';
import { useAuth } from '../auth/useAuth';
import { displayPhone, phoneError } from '../lib/phone';

/** Two-step phone login (phone → 4-digit code). Shared by admin and client login pages. */
export function PhoneLoginForm({ onSuccess }: { onSuccess?: (session: OtpVerifyResponse) => void }) {
  const auth = useAuth();
  const [phone, setPhone] = useState('');
  const [step, setStep] = useState<'phone' | 'code'>('phone');
  const [code, setCode] = useState('');
  const [hint, setHint] = useState<string | null>(null);
  const [phoneErr, setPhoneErr] = useState<string | null>(null);

  const request = useMutation({
    mutationFn: () => authApi.requestOtp({ phone }),
    meta: { silent: true },
    onSuccess: (res) => {
      setHint(res.dev_code_hint);
      setStep('code');
    },
  });
  const verify = useMutation({
    mutationFn: (value: string) => authApi.verifyOtp({ phone, code: value }),
    meta: { silent: true },
    onSuccess: (session) => {
      auth.login(session);
      onSuccess?.(session);
    },
  });

  // 429 on verify (too many attempts / new accounts from this address): re-entering the code cannot help until
  // the wait is over, so the code input is locked and only «Изменить номер» stays available.
  const verifyLocked = verify.isError && isApiError(verify.error, 'RATE_LIMITED');

  if (step === 'phone') {
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const err = phoneError(phone, 'Укажите номер телефона');
          setPhoneErr(err);
          if (!err) request.mutate();
        }}
      >
        <Stack>
          <TextInput
            label="Номер телефона"
            placeholder="+7 999 123-45-67"
            type="tel"
            autoComplete="tel"
            value={phone}
            onChange={(e) => {
              setPhone(e.currentTarget.value);
              setPhoneErr(null);
            }}
            error={phoneErr}
            required
            data-autofocus
          />
          {request.isError && <Alert color="red">{errorMessage(request.error)}</Alert>}
          <Button type="submit" loading={request.isPending}>
            Получить код
          </Button>
        </Stack>
      </form>
    );
  }

  return (
    <Stack>
      <Text size="sm">
        Код отправлен на {displayPhone(phone)}.{' '}
        {hint && (
          <Text span c="dimmed">
            Демо-режим: введите {hint}
          </Text>
        )}
      </Text>
      <PinInput
        length={4}
        type="number"
        oneTimeCode
        value={code}
        onChange={setCode}
        onComplete={(value) => verify.mutate(value)}
        aria-label="Код из СМС"
        autoFocus
        disabled={verifyLocked}
      />
      {verify.isError && <Alert color="red">{errorMessage(verify.error)}</Alert>}
      <Button
        onClick={() => verify.mutate(code)}
        loading={verify.isPending}
        disabled={code.length < 4 || verifyLocked}
      >
        Войти
      </Button>
      <Button
        variant="subtle"
        onClick={() => {
          verify.reset();
          request.reset();
          setCode('');
          setStep('phone');
        }}
      >
        Изменить номер
      </Button>
    </Stack>
  );
}
