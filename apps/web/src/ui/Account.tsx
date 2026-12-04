import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  authClient,
  boardAccess,
  claimBoard,
  inviteMember,
  refreshAccount,
  removeMember,
  setLinkAccess,
  signOut,
  useAccount,
  type AccountUser,
  type BoardAccess,
  type LinkAccess,
} from "../account";
import { linkProps, navigate } from "../router";
import { Icon, initials, panel, spring } from "./kit";

export function Avatar({ user, size = 32 }: { user: Pick<AccountUser, "name" | "image">; size?: number }) {
  const [broken, setBroken] = useState(false);
  const style = { width: size, height: size };
  return user.image && !broken ? (
    <img src={user.image} alt="" referrerPolicy="no-referrer" onError={() => setBroken(true)} style={style} className="rounded-full object-cover" />
  ) : (
    <span style={style} className="grid place-items-center rounded-full bg-accent text-[12px] font-bold text-white">
      {initials(user.name)}
    </span>
  );
}

/** "Sign in" when signed out; your avatar and a small menu when signed in. Hidden when the server has no accounts. */
export function AccountButton({ compact = false }: { compact?: boolean }) {
  const { enabled, user, openDialog } = useAccount();
  const [menu, setMenu] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const close = (e: PointerEvent): void => {
      if (!ref.current?.contains(e.target as Node)) setMenu(false);
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [menu]);
  if (!enabled) return null;
  if (!user) {
    return (
      <button
        type="button"
        onClick={() => {
          // Inside a board, a dialog keeps you on it; everywhere else, the full page.
          if (location.pathname.startsWith("/b/")) openDialog("signIn");
          else navigate(`/login?next=${encodeURIComponent(location.pathname + location.search)}`);
        }}
        className={`flex h-9 items-center gap-1.5 rounded-xl border border-line bg-paper px-3 text-[13px] font-bold text-ink hover:bg-hover ${compact ? "px-2.5" : ""}`}
      >
        <Icon name="user" className="h-4 w-4" />
        {!compact && "Sign in"}
      </button>
    );
  }
  return (
    <div ref={ref} className="relative">
      <button type="button" onClick={() => setMenu((m) => !m)} aria-label={`Account: ${user.name}`} className="grid h-9 w-9 place-items-center rounded-full ring-2 ring-transparent hover:ring-line">
        <Avatar user={user} />
      </button>
      <AnimatePresence>
        {menu && (
          <motion.div
            initial={{ opacity: 0, y: -6, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -4 }}
            transition={spring}
            className={`absolute right-0 top-11 z-50 w-64 p-2 ${panel} bg-paper`}
          >
            <div className="flex items-center gap-3 px-2 py-2">
              <Avatar user={user} size={36} />
              <div className="min-w-0">
                <p className="truncate text-[13px] font-bold text-ink">{user.name}</p>
                <p className="truncate text-[11px] text-muted">{user.email}</p>
              </div>
            </div>
            <a {...linkProps("/boards")} onClick={(e) => { setMenu(false); linkProps("/boards").onClick(e); }} className="flex h-9 items-center gap-2 rounded-lg px-2 text-[13px] font-semibold text-ink hover:bg-hover">
              <Icon name="map" className="h-4 w-4" /> My boards
            </a>
            <button
              type="button"
              onClick={() => {
                setMenu(false);
                void signOut();
              }}
              className="flex h-9 w-full items-center gap-2 rounded-lg px-2 text-[13px] font-semibold text-ink hover:bg-hover"
            >
              <Icon name="logout" className="h-4 w-4" /> Sign out
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export function GoogleMark() {
  return (
    <svg viewBox="0 0 24 24" className="h-4 w-4" aria-hidden>
      <path fill="#4285F4" d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.4h6.5a5.6 5.6 0 0 1-2.4 3.6v3h3.9c2.3-2.1 3.5-5.2 3.5-8.7z" />
      <path fill="#34A853" d="M12 24c3.2 0 6-1.1 8-2.9l-3.9-3a7.2 7.2 0 0 1-10.8-3.8h-4v3.1A12 12 0 0 0 12 24z" />
      <path fill="#FBBC05" d="M5.3 14.3a7.2 7.2 0 0 1 0-4.6V6.6h-4a12 12 0 0 0 0 10.8l4-3.1z" />
      <path fill="#EA4335" d="M12 4.8c1.8 0 3.3.6 4.6 1.8l3.4-3.4A12 12 0 0 0 1.3 6.6l4 3.1A7.2 7.2 0 0 1 12 4.8z" />
    </svg>
  );
}

export function GitHubMark() {
  return (
    <svg viewBox="0 0 24 24" className="h-4 w-4 fill-current" aria-hidden>
      <path d="M12 .5a11.5 11.5 0 0 0-3.6 22.4c.6.1.8-.3.8-.6v-2c-3.2.7-3.9-1.5-3.9-1.5-.5-1.3-1.3-1.7-1.3-1.7-1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.7-1.6-2.6-.3-5.3-1.3-5.3-5.7 0-1.3.5-2.3 1.2-3.1-.1-.3-.5-1.5.1-3.1 0 0 1-.3 3.2 1.2a11 11 0 0 1 5.8 0c2.2-1.5 3.2-1.2 3.2-1.2.6 1.6.2 2.8.1 3.1.8.8 1.2 1.9 1.2 3.1 0 4.4-2.7 5.4-5.3 5.7.4.4.8 1.1.8 2.2v3.2c0 .3.2.7.8.6A11.5 11.5 0 0 0 12 .5z" />
    </svg>
  );
}

function Field({ label, ...props }: { label: string } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className="block">
      <span className="mb-1 block text-[12px] font-semibold text-muted">{label}</span>
      <input {...props} className="h-10 w-full rounded-xl border border-line bg-field px-3 text-[14px] text-ink outline-none focus:border-accent" />
    </label>
  );
}

function Shell({ title, subtitle, onClose, children }: { title: string; subtitle?: string; onClose?: () => void; children: ReactNode }) {
  return (
    <motion.div className="fixed inset-0 z-[90] grid place-items-center bg-ink/30 p-4 backdrop-blur-sm" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onPointerDown={onClose}>
      <motion.div
        role="dialog"
        aria-label={title}
        initial={{ y: 12, scale: 0.97, opacity: 0 }}
        animate={{ y: 0, scale: 1, opacity: 1 }}
        exit={{ y: 8, opacity: 0 }}
        transition={spring}
        onPointerDown={(e) => e.stopPropagation()}
        className={`w-[380px] max-w-full space-y-4 p-6 ${panel} bg-paper`}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-[18px] font-extrabold text-ink">{title}</h2>
            {subtitle && <p className="mt-1 text-[13px] leading-relaxed text-muted">{subtitle}</p>}
          </div>
          {onClose && (
            <button type="button" onClick={onClose} aria-label="Close" className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-muted hover:bg-hover">
              <Icon name="close" className="h-4 w-4" />
            </button>
          )}
        </div>
        {children}
      </motion.div>
    </motion.div>
  );
}

export const errorText = (error: unknown, fallback: string): string => {
  const message = (error as { message?: string } | null)?.message;
  return message && message.length < 160 ? message : fallback;
};

export type AuthMode = "signIn" | "signUp" | "forgot";

/**
 * The sign-in / sign-up / reset logic, shared by the dialog (inside a board) and the full
 * /signup and /login page. `onDone` runs once the account is in (not for "forgot").
 */
export function useAuthFlow(mode: AuthMode, options: { onDone: () => void; returnTo: string }) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [sent, setSent] = useState(false);
  useEffect(() => {
    setError(undefined);
    setSent(false);
  }, [mode]);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      if (mode === "signUp") {
        const result = await authClient.signUp.email({ name: name.trim() || email.split("@")[0] || "You", email: email.trim(), password });
        if (result.error) throw result.error;
      } else if (mode === "signIn") {
        const result = await authClient.signIn.email({ email: email.trim(), password });
        if (result.error) throw result.error;
      } else {
        const result = await authClient.requestPasswordReset({ email: email.trim(), redirectTo: `${location.origin}/reset-password` });
        if (result.error) throw result.error;
        setSent(true);
        return;
      }
      await refreshAccount(true);
      setPassword("");
      options.onDone();
    } catch (err) {
      setError(errorText(err, mode === "signUp" ? "Couldn't create the account" : mode === "signIn" ? "Couldn't sign in" : "Couldn't send the email"));
    } finally {
      setBusy(false);
    }
  };

  const social = (provider: "google" | "github"): void => {
    setBusy(true);
    setError(undefined);
    void authClient.signIn
      .social({ provider, callbackURL: options.returnTo, errorCallbackURL: `/login?error=oauth&next=${encodeURIComponent(options.returnTo)}` })
      .then((result) => {
        if (result.error) {
          setError(errorText(result.error, "Couldn't start sign-in"));
          setBusy(false);
        }
      });
  };

  return { name, setName, email, setEmail, password, setPassword, busy, error, sent, submit, social };
}

/** Sign in, create an account, or ask for a password-reset email. Mounted once at the app root. */
export function AccountDialog() {
  const { dialog, methods, openDialog } = useAccount();
  const close = (): void => openDialog(null);
  const { name, setName, email, setEmail, password, setPassword, busy, error, sent, submit, social } = useAuthFlow(dialog ?? "signIn", {
    onDone: close,
    returnTo: location.pathname + location.search + location.hash,
  });

  const titles = { signIn: "Sign in to Tandem", signUp: "Create your account", forgot: "Reset your password" } as const;
  const subtitles = {
    signIn: "Your boards on every device, and control over who opens them.",
    signUp: "Free. Boards you make while signed in are yours.",
    forgot: "We'll email you a link to choose a new password.",
  } as const;

  return (
    <AnimatePresence>
      {dialog && (
        <Shell key="account" title={titles[dialog]} subtitle={subtitles[dialog]} onClose={close}>
          {dialog !== "forgot" && (methods.google || methods.github) && (
            <div className="space-y-2">
              {methods.google && (
                <button type="button" disabled={busy} onClick={() => social("google")} className="flex h-10 w-full items-center justify-center gap-2 rounded-xl border border-line bg-paper text-[13px] font-bold text-ink hover:bg-hover disabled:opacity-60">
                  <GoogleMark /> Continue with Google
                </button>
              )}
              {methods.github && (
                <button type="button" disabled={busy} onClick={() => social("github")} className="flex h-10 w-full items-center justify-center gap-2 rounded-xl border border-line bg-paper text-[13px] font-bold text-ink hover:bg-hover disabled:opacity-60">
                  <GitHubMark /> Continue with GitHub
                </button>
              )}
              <div className="flex items-center gap-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-muted">
                <span className="h-px flex-1 bg-line" /> or with email <span className="h-px flex-1 bg-line" />
              </div>
            </div>
          )}
          {sent ? (
            <p className="rounded-xl bg-canvas px-3 py-3 text-[13px] leading-relaxed text-ink">If an account uses {email}, a reset link is on its way. It works for one hour.</p>
          ) : (
            <form onSubmit={(e) => void submit(e)} className="space-y-3">
              {dialog === "signUp" && <Field label="Your name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" placeholder="Shown to people you work with" />}
              <Field label="Email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
              {dialog !== "forgot" && (
                <Field label="Password" type="password" required minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete={dialog === "signUp" ? "new-password" : "current-password"} placeholder={dialog === "signUp" ? "At least 8 characters" : ""} />
              )}
              {error && <p role="alert" className="rounded-lg bg-bad/10 px-3 py-2 text-[12px] font-semibold text-bad">{error}</p>}
              <button type="submit" disabled={busy} className="h-10 w-full rounded-xl bg-ink text-[14px] font-bold text-paper disabled:opacity-60">
                {busy ? "One moment…" : dialog === "signUp" ? "Create account" : dialog === "signIn" ? "Sign in" : "Send reset link"}
              </button>
            </form>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-muted">
            {dialog === "signIn" && (
              <>
                <button type="button" className="font-bold text-accent" onClick={() => openDialog("signUp")}>Create an account</button>
                {methods.reset && <button type="button" className="hover:text-ink" onClick={() => openDialog("forgot")}>Forgot password?</button>}
              </>
            )}
            {dialog !== "signIn" && (
              <button type="button" className="font-bold text-accent" onClick={() => openDialog("signIn")}>
                {dialog === "signUp" ? "I already have an account" : "Back to sign in"}
              </button>
            )}
          </div>
        </Shell>
      )}
    </AnimatePresence>
  );
}

/** /reset-password?token=…: the page the reset email links to. */
export function ResetPassword() {
  const token = new URLSearchParams(location.search).get("token");
  const failed = new URLSearchParams(location.search).get("error");
  const [password, setPassword] = useState("");
  const [state, setState] = useState<"idle" | "busy" | "done" | string>("idle");
  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!token) return;
    setState("busy");
    const result = await authClient.resetPassword({ newPassword: password, token });
    setState(result.error ? errorText(result.error, "That link has expired: ask for a new one") : "done");
  };
  return (
    <div className="grid min-h-full place-items-center bg-canvas p-4">
      <div className={`w-[380px] max-w-full space-y-4 p-6 ${panel} bg-paper`}>
        <h1 className="text-[18px] font-extrabold text-ink">Choose a new password</h1>
        {!token || failed ? (
          <p className="text-[13px] text-muted">This reset link is invalid or has expired. Ask for a new one from the sign-in screen.</p>
        ) : state === "done" ? (
          <>
            <p className="text-[13px] text-ink">Done. Sign in with your new password.</p>
            <button type="button" onClick={() => navigate("/login")} className="h-10 w-full rounded-xl bg-ink text-[14px] font-bold text-paper">
              Sign in
            </button>
          </>
        ) : (
          <form onSubmit={(e) => void submit(e)} className="space-y-3">
            <Field label="New password" type="password" required minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
            {state !== "idle" && state !== "busy" && <p role="alert" className="rounded-lg bg-bad/10 px-3 py-2 text-[12px] font-semibold text-bad">{state}</p>}
            <button type="submit" disabled={state === "busy"} className="h-10 w-full rounded-xl bg-ink text-[14px] font-bold text-paper disabled:opacity-60">
              Save password
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

const LINK_LABELS: Record<LinkAccess, { title: string; hint: string }> = {
  edit: { title: "Anyone with the link can edit", hint: "The way Tandem boards have always worked" },
  view: { title: "Anyone with the link can view", hint: "Only you and the people you invite can edit" },
  none: { title: "Only people you invite", hint: "Everyone else is turned away, even with the link" },
};

/** The "who has access" part of the share dialog. */
export function BoardAccessSection({ docId }: { docId: string }) {
  const { enabled, user, openDialog } = useAccount();
  const [access, setAccess] = useState<BoardAccess | undefined>();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"editor" | "viewer">("editor");
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const load = (): void => {
    void boardAccess(docId).then(setAccess, (e: unknown) => setError(errorText(e, "Couldn't load access")));
  };
  useEffect(load, [docId, user?.id]);
  if (!enabled) return null;
  const run = async (step: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      await step();
      load();
    } catch (e) {
      setError(errorText(e, "That didn't work"));
    } finally {
      setBusy(false);
    }
  };

  if (!user) {
    return (
      <div className="flex items-center gap-3 rounded-2xl border border-line bg-field p-3">
        <Icon name="lock" className="h-5 w-5 shrink-0 text-muted" />
        <p className="flex-1 text-[12px] leading-relaxed text-muted">
          {access?.owned ? `Owned by ${access.owner?.name ?? "someone"}.` : "Sign in to make boards yours and choose who can open them."}
        </p>
        <button type="button" onClick={() => openDialog("signIn")} className="h-8 shrink-0 rounded-xl bg-ink px-3 text-[12px] font-bold text-paper">
          Sign in
        </button>
      </div>
    );
  }
  if (!access) return <div className="h-16 animate-pulse rounded-2xl bg-canvas" />;
  if (!access.owned) {
    return (
      <div className="space-y-2 rounded-2xl border border-line bg-field p-3">
        <p className="text-[13px] font-bold text-ink">Nobody owns this board yet</p>
        <p className="text-[12px] leading-relaxed text-muted">Anyone with the link can edit it. Make it yours to decide who can open it and invite people by email.</p>
        <button type="button" disabled={busy} onClick={() => void run(() => claimBoard(docId))} className="h-9 rounded-xl bg-accent px-3 text-[12px] font-bold text-white disabled:opacity-60">
          Make this board mine
        </button>
        {error && <p className="text-[12px] font-semibold text-bad">{error}</p>}
      </div>
    );
  }
  if (!access.isOwner) {
    return (
      <div className="flex items-center gap-3 rounded-2xl border border-line bg-field p-3">
        {access.owner && <Avatar user={access.owner} size={30} />}
        <p className="text-[12px] leading-relaxed text-muted">
          Owned by <b className="text-ink">{access.owner?.name}</b>. You can {access.you === "viewer" ? "view" : "edit"} it.
        </p>
      </div>
    );
  }
  return (
    <div className="space-y-3 rounded-2xl border border-line bg-field p-3">
      <div>
        <p className="mb-1.5 text-[12px] font-semibold text-muted">General access</p>
        <div className="space-y-1">
          {(Object.keys(LINK_LABELS) as LinkAccess[]).map((option) => (
            <button
              key={option}
              type="button"
              disabled={busy}
              onClick={() => void run(() => setLinkAccess(docId, option))}
              className={`flex w-full items-start gap-2 rounded-xl px-2.5 py-2 text-left ${access.linkAccess === option ? "bg-accent/10 ring-1 ring-accent/40" : "hover:bg-hover"}`}
            >
              <span className={`mt-1 h-3 w-3 shrink-0 rounded-full border-2 ${access.linkAccess === option ? "border-accent bg-accent" : "border-line"}`} />
              <span>
                <span className="block text-[13px] font-bold text-ink">{LINK_LABELS[option].title}</span>
                <span className="block text-[11px] text-muted">{LINK_LABELS[option].hint}</span>
              </span>
            </button>
          ))}
        </div>
      </div>
      <form
        className="flex gap-1.5"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            await inviteMember(docId, email, role);
            setEmail("");
          });
        }}
      >
        <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Invite by email" className="h-9 min-w-0 flex-1 rounded-xl border border-line bg-paper px-3 text-[13px] text-ink outline-none focus:border-accent" />
        <select value={role} onChange={(e) => setRole(e.target.value as "editor" | "viewer")} aria-label="Role" className="h-9 rounded-xl border border-line bg-paper px-2 text-[12px] font-semibold text-ink">
          <option value="editor">Can edit</option>
          <option value="viewer">Can view</option>
        </select>
        <button type="submit" disabled={busy} className="h-9 rounded-xl bg-ink px-3 text-[12px] font-bold text-paper disabled:opacity-60">
          Invite
        </button>
      </form>
      {error && <p role="alert" className="text-[12px] font-semibold text-bad">{error}</p>}
      {access.members && access.members.length > 0 && (
        <ul className="space-y-1">
          {access.members.map((m) => (
            <li key={m.id} className="flex items-center gap-2 rounded-xl px-1 py-1">
              <Avatar user={m} size={26} />
              <div className="min-w-0 flex-1">
                <p className="truncate text-[12px] font-bold text-ink">{m.name}</p>
                <p className="truncate text-[11px] text-muted">{m.email}</p>
              </div>
              <span className="text-[11px] font-semibold text-muted">{m.role === "viewer" ? "Can view" : "Can edit"}</span>
              <button type="button" disabled={busy} title={`Remove ${m.name}`} onClick={() => void run(() => removeMember(docId, m.id))} className="grid h-7 w-7 place-items-center rounded-lg text-muted hover:bg-hover hover:text-bad">
                <Icon name="close" className="h-3.5 w-3.5" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Over the canvas when the sync server turned us away from a private board. */
export function NoAccess({ reason }: { reason: string }) {
  const { user, openDialog } = useAccount();
  // Signing in (or switching accounts) here changes who we are to the sync server: reconnect.
  const seen = useRef(user?.id);
  useEffect(() => {
    if (user?.id !== seen.current) location.reload();
  }, [user?.id]);
  return (
    <div className="absolute inset-0 z-[60] grid place-items-center bg-canvas/90 p-4 backdrop-blur-sm">
      <div className={`w-[400px] max-w-full space-y-4 p-6 text-center ${panel} bg-paper`}>
        <span className="mx-auto grid h-12 w-12 place-items-center rounded-2xl bg-canvas text-ink">
          <Icon name="lock" className="h-6 w-6" />
        </span>
        <h2 className="text-[18px] font-extrabold text-ink">This board is private</h2>
        <p className="text-[13px] leading-relaxed text-muted">
          {user ? `You're signed in as ${user.email}, but the owner hasn't invited you. Ask them to add that email.` : reason.includes("sign in") ? "Sign in to open it. If the owner invited you, it opens straight away." : reason}
        </p>
        <div className="flex justify-center gap-2">
          {!user && (
            <button type="button" onClick={() => openDialog("signIn")} className="h-10 rounded-xl bg-ink px-4 text-[13px] font-bold text-paper">
              Sign in
            </button>
          )}
          <button type="button" onClick={() => navigate("/boards")} className="h-10 rounded-xl border border-line px-4 text-[13px] font-bold text-ink hover:bg-hover">
            My boards
          </button>
        </div>
      </div>
    </div>
  );
}
