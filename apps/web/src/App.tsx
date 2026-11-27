import { useQuery } from '@tanstack/react-query';
import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
import type { HealthResponse } from '@app/contracts';
import { NoticeProvider } from './components/ui';
import { DocumentPage } from './pages/DocumentPage';
import { DocumentsPage } from './pages/DocumentsPage';

async function fetchReady(): Promise<HealthResponse> {
  const res = await fetch('/api/readyz');
  return (await res.json()) as HealthResponse;
}

/** Shows a quiet banner only when something is wrong; uploads keep working while Redis is down. */
function HealthBanner() {
  const health = useQuery({
    queryKey: ['readyz'],
    queryFn: fetchReady,
    refetchInterval: 15_000,
    retry: false,
  });
  if (health.isPending || health.data?.status === 'ok') return null;
  const text = health.isError
    ? 'Cannot reach the server. Changes will not save until it is back.'
    : health.data?.status === 'degraded'
      ? 'The job queue is unavailable. Uploads and reviews still save; extraction resumes automatically.'
      : 'The server is having trouble. Some actions may fail.';
  return <div className="health-banner">{text}</div>;
}

export function App() {
  return (
    <BrowserRouter>
      <NoticeProvider>
        <header className="topbar">
          <Link to="/" className="brand">
            Document Review
          </Link>
        </header>
        <HealthBanner />
        <main className="container">
          <Routes>
            <Route path="/" element={<DocumentsPage />} />
            <Route path="/documents/:id" element={<DocumentPage />} />
            <Route
              path="*"
              element={
                <p>
                  Page not found. <Link to="/">Go to documents</Link>
                </p>
              }
            />
          </Routes>
        </main>
      </NoticeProvider>
    </BrowserRouter>
  );
}
