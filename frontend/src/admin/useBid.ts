import { useParams } from 'react-router-dom';

/** Current business id from /admin/:bid/... */
export function useBid(): string {
  const { bid } = useParams();
  if (!bid) throw new Error('useBid() used outside /admin/:bid routes');
  return bid;
}
