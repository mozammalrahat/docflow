import { useQuery } from '@tanstack/react-query';
import type { HealthResponse } from '@app/contracts';

async function fetchHealth(): Promise<HealthResponse> {
  const res = await fetch('/api/healthz');
  if (!res.ok) throw new Error(`API returned ${res.status}`);
  return (await res.json()) as HealthResponse;
}

export function App() {
  const health = useQuery({ queryKey: ['health'], queryFn: fetchHealth });

  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', padding: 24 }}>
      <h1>Document Review</h1>
      <p>API: {health.isPending ? 'checking…' : health.isError ? 'unreachable' : health.data.status}</p>
    </main>
  );
}
