import { useState } from "react";
import ParticleField from "./ParticleField.jsx";

const authCode = "0e8f7c5c6e4a1f2b9d8c0a736b41d2e";

export default function App() {
  const [copied, setCopied] = useState(false);

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(authCode);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  }

  return (
    <>
      <ParticleField />
      <main>
        <section className="auth" aria-label="Authentication code">
          <div className="brand">
            <svg className="brand-mark" viewBox="0 0 24 28" aria-hidden="true">
              <path fill="#4285f4" d="M12 1 1 24h5.1L16.5 3.2z" />
              <path fill="#34a853" d="m12 1 11 23h-5.1L7.5 3.2z" />
              <path fill="#fbbc04" d="m8.3 14.6-2.2 4.7h11.8l-2.2-4.7z" />
              <path fill="#ea4335" d="M6.1 19.3 3.9 24h16.2l-2.2-4.7z" />
            </svg>
            <span>Google Antigravity</span>
          </div>
          <p className="prompt">
            Paste this code into your application to complete authentication.
          </p>
          <div className="token">
            <code>{authCode}</code>
          </div>
          <button type="button" onClick={copyCode}>
            {copied ? "Copied" : "Copy to Clipboard"}
          </button>
          <nav className="links" aria-label="Resources">
            <a href="https://antigravity.google/docs">Docs</a>
            <i aria-hidden="true">·</i>
            <a href="https://x.com/googleantigravity">Twitter</a>
          </nav>
        </section>
      </main>
    </>
  );
}
