export function ErrorPage({ error }: { error: unknown }) {
  return (
    <div className="page">
      <h1>Something went wrong</h1>
      <pre className="error-box">{error instanceof Error ? error.message : String(error)}</pre>
    </div>
  );
}
