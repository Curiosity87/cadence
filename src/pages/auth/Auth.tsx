import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { api, type Owner } from "../../api.ts";
import { Logo } from "../../components/Logo.tsx";
import { browserTimezone } from "../../time.ts";
import { useI18n } from "../../i18n.tsx";

type AuthConfig = { signupOpen: boolean; resetByEmail: boolean };

function AuthShell({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="booking-wrap">
      <div className="booking-card" style={{ maxWidth: 420, padding: 32 }}>
        <div style={{ marginBottom: 24 }}>
          <Logo />
        </div>
        <h1 style={{ fontSize: 22, marginBottom: 20 }}>{title}</h1>
        {children}
      </div>
    </div>
  );
}

function Field(props: { id: string; label: string; hint?: string; type?: string; value: string; onChange: (v: string) => void; autoComplete?: string }) {
  return (
    <div className="field">
      <label htmlFor={props.id}>{props.label}</label>
      <input
        id={props.id}
        type={props.type ?? "text"}
        required
        autoComplete={props.autoComplete}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
      />
      {props.hint && <span className="hint">{props.hint}</span>}
    </div>
  );
}

/** Submits, shows the server's error, and on success applies the account's language and opens the dashboard. */
function useSubmit(path: string, body: () => unknown) {
  const { setLanguage } = useI18n();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      const owner = await api<Owner>(path, { body: body() });
      setLanguage(owner.language);
      const next = params.get("next") ?? "";
      navigate(next.startsWith("/app") ? next : "/app");
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return { submit, error, busy };
}

function useAuthConfig() {
  const [config, setConfig] = useState<AuthConfig | null>(null);
  useEffect(() => {
    api<AuthConfig>("/auth/config").then(setConfig);
  }, []);
  return config;
}

export function Login() {
  const { t } = useI18n();
  const a = t.auth;
  const config = useAuthConfig();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const { submit, error, busy } = useSubmit("/auth/login", () => ({ email, password }));
  return (
    <AuthShell title={a.loginTitle}>
      <form onSubmit={submit}>
        <Field id="email" label={a.emailOrLink} value={email} onChange={setEmail} autoComplete="username" />
        <Field id="password" label={a.password} type="password" value={password} onChange={setPassword} autoComplete="current-password" />
        {error && <p className="error" role="alert">{error}</p>}
        <button className="btn btn-primary" style={{ width: "100%" }} disabled={busy}>{a.login}</button>
      </form>
      <p className="muted" style={{ fontSize: 14, marginTop: 20 }}>
        <Link to="/forgot">{a.forgotLink}</Link>
        {config?.signupOpen && (
          <>
            {" · "}
            {a.noAccount} <Link to="/signup">{a.signup}</Link>
          </>
        )}
      </p>
    </AuthShell>
  );
}

export function Signup() {
  const { t, lang } = useI18n();
  const a = t.auth;
  const config = useAuthConfig();
  const [form, setForm] = useState({ name: "", email: "", slug: "", password: "", code: "" });
  const set = (key: keyof typeof form) => (v: string) => setForm({ ...form, [key]: key === "slug" ? v.toLowerCase() : v });
  const { submit, error, busy } = useSubmit("/auth/signup", () => ({ ...form, language: lang, timezone: browserTimezone() }));

  if (config && !config.signupOpen) {
    return (
      <AuthShell title={a.signupTitle}>
        <p className="muted">{a.signupClosed}</p>
        <p style={{ marginTop: 16 }}><Link to="/login">{a.backToLogin}</Link></p>
      </AuthShell>
    );
  }
  return (
    <AuthShell title={a.signupTitle}>
      <form onSubmit={submit}>
        <Field id="name" label={a.name} value={form.name} onChange={set("name")} autoComplete="name" />
        <Field id="email" label={a.email} type="email" value={form.email} onChange={set("email")} autoComplete="email" />
        <Field id="slug" label={a.link} hint={`${location.host}/${form.slug || "…"}`} value={form.slug} onChange={set("slug")} autoComplete="username" />
        <Field id="password" label={a.password} hint={a.passwordHint} type="password" value={form.password} onChange={set("password")} autoComplete="new-password" />
        <Field id="code" label={a.code} hint={a.codeHint} value={form.code} onChange={set("code")} autoComplete="off" />
        {error && <p className="error" role="alert">{error}</p>}
        <button className="btn btn-primary" style={{ width: "100%" }} disabled={busy}>{a.signup}</button>
      </form>
      <p className="muted" style={{ fontSize: 14, marginTop: 20 }}>
        {a.haveAccount} <Link to="/login">{a.login}</Link>
      </p>
    </AuthShell>
  );
}

export function Forgot() {
  const { t } = useI18n();
  const a = t.auth;
  const config = useAuthConfig();
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    try {
      await api("/auth/forgot", { body: { email } });
      setSent(true);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <AuthShell title={a.forgotTitle}>
      {config && !config.resetByEmail ? (
        <p className="muted">{a.noEmail}</p>
      ) : sent ? (
        <p className="muted" role="status">{a.linkSent}</p>
      ) : (
        <form onSubmit={submit}>
          <Field id="email" label={a.email} type="email" value={email} onChange={setEmail} autoComplete="email" />
          {error && <p className="error" role="alert">{error}</p>}
          <button className="btn btn-primary" style={{ width: "100%" }}>{a.sendLink}</button>
        </form>
      )}
      <p style={{ fontSize: 14, marginTop: 20 }}><Link to="/login">{a.backToLogin}</Link></p>
    </AuthShell>
  );
}

export function Reset() {
  const { t } = useI18n();
  const a = t.auth;
  const { token = "" } = useParams();
  const [password, setPassword] = useState("");
  const { submit, error, busy } = useSubmit("/auth/reset", () => ({ token, password }));
  return (
    <AuthShell title={a.resetTitle}>
      <form onSubmit={submit}>
        <Field id="password" label={a.newPassword} hint={a.passwordHint} type="password" value={password} onChange={setPassword} autoComplete="new-password" />
        {error && <p className="error" role="alert">{error}</p>}
        <button className="btn btn-primary" style={{ width: "100%" }} disabled={busy}>{a.login}</button>
      </form>
      <p style={{ fontSize: 14, marginTop: 20 }}><Link to="/forgot">{a.forgotLink}</Link></p>
    </AuthShell>
  );
}
