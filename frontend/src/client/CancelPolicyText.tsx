import { hoursLabel } from './text';

/** Business cancel policy in one sentence. */
export function CancelPolicyText({ hours }: { hours: number }) {
  return hours > 0 ? (
    <>Отменить бронирование можно не позднее чем за {hoursLabel(hours)} до начала.</>
  ) : (
    <>Отменить можно в любой момент до начала.</>
  );
}
