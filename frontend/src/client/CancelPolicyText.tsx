import { hoursLabel } from './text';

/** Business cancel policy in one sentence. */
export function CancelPolicyText({ hours }: { hours: number }) {
  return hours > 0 ? (
    <>Отменить бронирование можно не позднее чем за {hoursLabel(hours)} до начала.</>
  ) : (
    <>Отменить можно в любой момент до начала.</>
  );
}

/** Warning for a booking made inside the cancel-policy window: it can't be cancelled online at all. */
export function NoOnlineCancelText({ hours }: { hours: number }) {
  return (
    <>
      До начала меньше {hoursLabel(hours)}, поэтому эту бронь нельзя будет отменить онлайн — только через
      студию.
    </>
  );
}
