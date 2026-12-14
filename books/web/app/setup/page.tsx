export default function SetupPage() {
  return (
    <section className="card">
      <h1>Sign-in is not configured</h1>
      <p>
        Production needs GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, and
        AUTH_ALLOWED_EMAILS. The API stays on BOOKS_API_URL and never exposes the database
        to the browser.
      </p>
    </section>
  );
}
