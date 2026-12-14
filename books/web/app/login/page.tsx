export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const params = await searchParams;
  const message =
    params.error === "denied"
      ? "That Google account is not on AUTH_ALLOWED_EMAILS."
      : params.error
        ? "Google sign-in did not complete."
        : "Sign in with a Google account on the allowlist.";
  return (
    <section className="card">
      <h1>Sign in</h1>
      <p>{message}</p>
      <a href="/api/auth/login">Continue with Google</a>
    </section>
  );
}
