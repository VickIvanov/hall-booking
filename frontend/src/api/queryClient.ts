import { MutationCache, QueryClient } from '@tanstack/react-query';
import { notifications } from '@mantine/notifications';
import { ApiError, errorMessage } from './client';

export const queryClient = new QueryClient({
  // Mutations show an error toast by default; opt out with `meta: { silent: true }` when the UI renders the error itself.
  mutationCache: new MutationCache({
    onError: (err, _vars, _ctx, mutation) => {
      if (mutation.meta?.silent) return;
      notifications.show({ color: 'red', title: 'Ошибка', message: errorMessage(err) });
    },
  }),
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      refetchOnWindowFocus: false,
      retry: (failureCount, err) => !(err instanceof ApiError && err.status < 500) && failureCount < 2,
    },
  },
});
