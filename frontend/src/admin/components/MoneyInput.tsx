import { NumberInput, type NumberInputProps } from '@mantine/core';
import { kopecksToRub, parseRubInput, rubToKopecks } from '../lib/money';

type Props = Omit<NumberInputProps, 'value' | 'onChange'> & {
  /** Kopecks; null = empty. */
  value: number | null;
  onChange: (kopecks: number | null) => void;
};

/** Ruble amount input bound to an integer-kopecks value. */
export function MoneyInput({ value, onChange, ...rest }: Props) {
  return (
    <NumberInput
      min={0}
      decimalScale={2}
      thousandSeparator=" "
      decimalSeparator=","
      suffix=" ₽"
      allowNegative={false}
      {...rest}
      value={value === null ? '' : kopecksToRub(value)}
      onChange={(v) => {
        const rub = parseRubInput(v);
        onChange(rub === null ? null : rubToKopecks(rub));
      }}
    />
  );
}
