/** HTML for a listing that has left the MLS feed. Served with HTTP 410. */
export function listingGoneHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <meta name="robots" content="noindex"/>
  <title>This listing is no longer available</title>
  <style>
    body { margin: 0; font-family: Georgia, "Times New Roman", serif; background: #f6f1e8; color: #1c1a17; }
    main { max-width: 40rem; margin: 0 auto; padding: 4rem 1.5rem; text-align: center; }
    h1 { font-size: 2rem; margin: 0 0 1rem; }
    p { font-family: system-ui, sans-serif; line-height: 1.5; color: #4a453e; }
    a { color: #9a7b3c; font-weight: 600; }
  </style>
</head>
<body>
  <main>
    <h1>This listing is no longer available</h1>
    <p>The home you were looking at is no longer in the active MLS feed — it may have sold or been withdrawn.</p>
    <p><a href="/">Back to the homepage</a> · <a href="/listings">Search homes for sale</a></p>
  </main>
</body>
</html>`;
}

export function listingThrottleHtml(retryAfter: string | null): string {
  const wait = retryAfter ? ` Please wait ${retryAfter} seconds before continuing.` : " Please wait a moment before continuing.";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>Please slow down</title>
  <style>
    body { margin: 0; font-family: Georgia, "Times New Roman", serif; background: #f6f1e8; color: #1c1a17; }
    main { max-width: 40rem; margin: 0 auto; padding: 4rem 1.5rem; text-align: center; }
    h1 { font-size: 2rem; margin: 0 0 1rem; }
    p { font-family: system-ui, sans-serif; line-height: 1.5; color: #4a453e; }
    a { color: #9a7b3c; font-weight: 600; }
  </style>
</head>
<body>
  <main>
    <h1>Too many requests</h1>
    <p>Listing search is temporarily paused for this connection.${wait}</p>
    <p>After that, you can <a href="/listings">return to the search</a> or <a href="/">go to the homepage</a>.</p>
  </main>
</body>
</html>`;
}
