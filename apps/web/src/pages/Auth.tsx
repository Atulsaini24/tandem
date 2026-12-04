import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useState, type ReactNode } from "react";
import { signOut, useAccount } from "../account";
import { Avatar, GitHubMark, GoogleMark, useAuthFlow, type AuthMode } from "../ui/Account";
import { Icon, Logo, type IconName } from "../ui/kit";
import { linkProps, navigate } from "../router";

/**
 * /signup and /login: a full page in the homepage's look. The left side is a tiny live
 * board where two people type into the same note at once, and both keep their words,
 * which is the product's promise in one picture. Phones get the form on its own.
 */
export default function AuthPage({ mode: initial, next }: { mode: "signIn" | "signUp"; next?: string }) {
  const [mode, setMode] = useState<AuthMode>(initial);
  useEffect(() => setMode(initial), [initial]);
  useEffect(() => {
    document.title = mode === "signUp" ? "Create your account · Tandem" : mode === "signIn" ? "Sign in · Tandem" : "Reset your password · Tandem";
  }, [mode]);

  return (
    <div className="relative min-h-screen overflow-hidden bg-[#05060a] text-white">
      <Backdrop />
      <div className="relative mx-auto grid min-h-screen max-w-7xl lg:grid-cols-[1.08fr_1fr]">
        <aside className="relative hidden flex-col justify-between px-10 py-9 lg:flex xl:px-14">
          <Brand />
          <div className="my-10">
            <h1 className="font-display text-[clamp(52px,5.4vw,84px)] leading-[0.9] tracking-[-0.02em]">
              Your ideas,
              <span className="block bg-gradient-to-r from-[#7aa2ff] via-[#c59bff] to-[#ff9f7a] bg-clip-text italic text-transparent">on every device.</span>
            </h1>
            <LiveBoard />
          </div>
          <ul className="grid gap-3 text-[13px] text-white/70 xl:grid-cols-3">
            <Perk icon="map">Your boards follow you to every device</Perk>
            <Perk icon="lock">Invite-only boards, shared by email</Perk>
            <Perk icon="sparkle">Still works offline. No account needed to start</Perk>
          </ul>
        </aside>

        <main className="flex flex-col px-5 py-7 sm:px-8 lg:justify-center lg:py-12">
          <div className="lg:hidden">
            <Brand />
          </div>
          <div className="mx-auto my-auto w-full max-w-[440px] pt-8 lg:pt-0">
            <Card mode={mode} setMode={setMode} next={next ?? "/boards"} />
          </div>
        </main>
      </div>
    </div>
  );
}

function Backdrop() {
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0">
      <div className="absolute -left-40 -top-40 h-[620px] w-[620px] rounded-full bg-[#2f63ff]/25 blur-[140px]" />
      <div className="absolute -bottom-52 left-1/3 h-[560px] w-[560px] rounded-full bg-[#ff8a5b]/15 blur-[150px]" />
      <div className="absolute -right-32 top-1/4 h-[480px] w-[480px] rounded-full bg-[#9b6bff]/20 blur-[140px]" />
      <div className="absolute inset-0 bg-[radial-gradient(rgba(255,255,255,0.07)_1px,transparent_1px)] [background-size:26px_26px] [mask-image:radial-gradient(ellipse_at_center,black,transparent_75%)]" />
    </div>
  );
}

function Brand() {
  return (
    <a {...linkProps("/")} className="inline-flex items-center gap-2.5">
      <Logo />
      <span className="text-[17px] font-extrabold tracking-tight">Tandem</span>
    </a>
  );
}

function Perk({ icon, children }: { icon: IconName; children: ReactNode }) {
  return (
    <li className="flex items-start gap-2.5 rounded-2xl border border-white/10 bg-white/[0.03] px-3.5 py-3 backdrop-blur-sm">
      <Icon name={icon} className="mt-0.5 h-4 w-4 shrink-0 text-[#9fb8ff]" />
      <span className="leading-snug">{children}</span>
    </li>
  );
}

// --- the live board -------------------------------------------------------------------

const ANN = " for launch";
const RAVI = "Our ";
const STEPS = ANN.length + 16; // typing, then a pause on the merged note

/** Two people typing into one note at the same moment; both keep their words. */
function LiveBoard() {
  const still = useReducedMotion();
  const [step, setStep] = useState(still ? ANN.length : 0);
  useEffect(() => {
    if (still) return;
    const timer = setInterval(() => setStep((s) => (s + 1) % STEPS), 150);
    return () => clearInterval(timer);
  }, [still]);
  const ann = ANN.slice(0, Math.min(step, ANN.length));
  const ravi = RAVI.slice(0, Math.min(Math.floor(step / 2.4), RAVI.length));
  const merged = step >= ANN.length;

  return (
    <div className="relative mt-9 h-[300px] max-w-[560px] rounded-[28px] border border-white/10 bg-white/[0.03] p-5 shadow-[0_30px_80px_-30px_rgba(47,99,255,0.45)] backdrop-blur-md">
      <div className="flex items-center gap-2 text-[11px] font-semibold text-white/50">
        <span className="h-2 w-2 rounded-full bg-[#3ddc97] shadow-[0_0_10px_#3ddc97]" /> Launch board · live
        <span className="ml-auto flex -space-x-1.5">
          {["#2f63ff", "#ef6b3a", "#1e8f5a"].map((c, i) => (
            <span key={c} style={{ background: c }} className="grid h-6 w-6 place-items-center rounded-full text-[9px] font-bold ring-2 ring-[#0b0d14]">
              {["AN", "RA", "MK"][i]}
            </span>
          ))}
        </span>
      </div>

      <Sticky className="left-6 top-16 rotate-[-4deg] bg-[#a8d8ff]" delay={0}>Interview 5 users</Sticky>
      <Sticky className="bottom-6 left-14 rotate-[3deg] bg-[#ffb3c7]" delay={0.8}>Pricing page v2</Sticky>
      <Sticky className="bottom-10 right-6 rotate-[-2deg] bg-[#b9f0c9]" delay={1.6}>Ship on Friday 🚀</Sticky>

      {/* The note both of them are typing in. */}
      <div className="absolute left-1/2 top-[86px] w-[250px] -translate-x-[18%] rotate-[1.5deg] rounded-xl bg-[#ffd84d] p-4 text-[#1d1a12] shadow-[0_18px_40px_-12px_rgba(0,0,0,0.6)]">
        <p className="min-h-[56px] text-[19px] font-semibold leading-snug">
          <span>{ravi}</span>
          <Caret color="#ef6b3a" name="Ravi" show={!merged} />
          <span>plan</span>
          <span>{ann}</span>
          <Caret color="#2f63ff" name="Ann" show={!merged} />
        </p>
        <AnimatePresence>
          {merged && (
            <motion.p
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
              className="mt-2 inline-flex items-center gap-1 rounded-full bg-[#1d1a12]/10 px-2 py-0.5 text-[11px] font-bold"
            >
              ✓ Both kept their words
            </motion.p>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}

function Caret({ color, name, show }: { color: string; name: string; show: boolean }) {
  if (!show) return null;
  return (
    <span className="relative mx-[1px] inline-block h-[1.05em] w-[2px] translate-y-[2px] animate-pulse" style={{ background: color }}>
      <span style={{ background: color }} className="absolute -top-5 left-0 whitespace-nowrap rounded-md px-1.5 py-[1px] text-[10px] font-bold text-white">
        {name}
      </span>
    </span>
  );
}

function Sticky({ className, delay, children }: { className: string; delay: number; children: ReactNode }) {
  const still = useReducedMotion();
  return (
    <motion.div
      animate={still ? {} : { y: [0, -6, 0] }}
      transition={{ duration: 5, repeat: Infinity, ease: "easeInOut", delay }}
      className={`absolute w-[150px] rounded-lg p-3 text-[13px] font-semibold text-[#1d1a12] shadow-[0_12px_30px_-10px_rgba(0,0,0,0.6)] ${className}`}
    >
      {children}
    </motion.div>
  );
}

// --- the form -------------------------------------------------------------------------

const COPY = {
  signUp: { title: "Create your account", sub: "Free, and no card. Boards you make are yours to share or lock.", cta: "Create account" },
  signIn: { title: "Welcome back", sub: "Sign in to pick up your boards on this device.", cta: "Sign in" },
  forgot: { title: "Reset your password", sub: "We'll email you a link to choose a new one.", cta: "Send reset link" },
} as const;

function Card({ mode, setMode, next }: { mode: AuthMode; setMode: (m: AuthMode) => void; next: string }) {
  const { enabled, methods, user } = useAccount();
  const flow = useAuthFlow(mode, { onDone: () => navigate(next, { replace: true }), returnTo: next });
  const [showPassword, setShowPassword] = useState(false);
  const oauthFailed = new URLSearchParams(location.search).get("error") === "oauth";

  const shell = (children: ReactNode) => (
    <motion.div
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ type: "spring", stiffness: 260, damping: 28 }}
      className="rounded-[28px] border border-white/10 bg-white/[0.045] p-7 shadow-[0_40px_120px_-40px_rgba(0,0,0,0.9)] backdrop-blur-2xl sm:p-8"
    >
      {children}
    </motion.div>
  );

  if (enabled === undefined) return shell(<div className="h-[420px] animate-pulse rounded-2xl bg-white/5" />);

  if (user) {
    return shell(
      <div className="text-center">
        <div className="mx-auto w-fit rounded-full p-1 ring-2 ring-[#7aa2ff]/60">
          <Avatar user={user} size={64} />
        </div>
        <h2 className="mt-4 font-display text-[34px] leading-tight">Hi, {user.name.split(" ")[0]}</h2>
        <p className="mt-1 text-[14px] text-white/60">You're signed in as {user.email}.</p>
        <button type="button" onClick={() => navigate(next)} className="mt-6 flex h-12 w-full items-center justify-center gap-2 rounded-full bg-white text-[15px] font-bold text-[#05060a] transition-transform hover:-translate-y-0.5">
          Open my boards <Icon name="back2" className="h-4 w-4 rotate-180" />
        </button>
        <button type="button" onClick={() => void signOut()} className="mt-3 text-[13px] font-semibold text-white/50 hover:text-white">
          Use another account
        </button>
      </div>,
    );
  }

  if (!enabled) {
    return shell(
      <div className="text-center">
        <h2 className="font-display text-[34px] leading-tight">Accounts are off here</h2>
        <p className="mt-2 text-[14px] leading-relaxed text-white/60">This server runs without sign-in. Everything still works: boards live on this device and open by link.</p>
        <a {...linkProps("/boards")} className="mt-6 flex h-12 items-center justify-center rounded-full bg-white text-[15px] font-bold text-[#05060a]">
          Continue to my boards
        </a>
      </div>,
    );
  }

  const copy = COPY[mode];
  return shell(
    <>
      {mode !== "forgot" && (
        <div role="tablist" aria-label="Account" className="relative mb-7 grid grid-cols-2 rounded-full border border-white/10 bg-black/30 p-1 text-[13px] font-bold">
          {(["signUp", "signIn"] as const).map((m) => (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={mode === m}
              onClick={() => {
                setMode(m);
                history.replaceState(null, "", `${m === "signUp" ? "/signup" : "/login"}${next !== "/boards" ? `?next=${encodeURIComponent(next)}` : ""}`);
              }}
              className={`relative h-9 rounded-full transition-colors ${mode === m ? "text-[#05060a]" : "text-white/60 hover:text-white"}`}
            >
              {mode === m && <motion.span layoutId="auth-tab" className="absolute inset-0 rounded-full bg-white" transition={{ type: "spring", stiffness: 420, damping: 34 }} />}
              <span className="relative">{m === "signUp" ? "Sign up" : "Sign in"}</span>
            </button>
          ))}
        </div>
      )}

      <AnimatePresence mode="wait" initial={false}>
        <motion.div key={mode} initial={{ opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -12 }} transition={{ duration: 0.18 }}>
          <h2 className="font-display text-[40px] leading-[1] tracking-[-0.01em]">{copy.title}</h2>
          <p className="mt-2 text-[14px] leading-relaxed text-white/60">{copy.sub}</p>

          {mode !== "forgot" && (methods.google || methods.github) && (
            <div className="mt-6 grid gap-2.5 sm:grid-cols-2">
              {methods.google && (
                <button type="button" disabled={flow.busy} onClick={() => flow.social("google")} className="flex h-12 items-center justify-center gap-2.5 rounded-2xl bg-white text-[14px] font-bold text-[#1f1f1f] transition-transform hover:-translate-y-0.5 disabled:opacity-60">
                  <GoogleMark /> Google
                </button>
              )}
              {methods.github && (
                <button type="button" disabled={flow.busy} onClick={() => flow.social("github")} className="flex h-12 items-center justify-center gap-2.5 rounded-2xl border border-white/15 bg-white/5 text-[14px] font-bold text-white transition-transform hover:-translate-y-0.5 hover:bg-white/10 disabled:opacity-60">
                  <GitHubMark /> GitHub
                </button>
              )}
            </div>
          )}
          {mode !== "forgot" && (methods.google || methods.github) && (
            <div className="my-6 flex items-center gap-3 text-[11px] font-semibold uppercase tracking-[0.16em] text-white/35">
              <span className="h-px flex-1 bg-white/10" /> or with email <span className="h-px flex-1 bg-white/10" />
            </div>
          )}

          {flow.sent ? (
            <div className="mt-6 rounded-2xl border border-[#3ddc97]/30 bg-[#3ddc97]/10 p-4 text-[14px] leading-relaxed text-white/85">
              If an account uses <b>{flow.email}</b>, a reset link is on its way. It works for one hour.
            </div>
          ) : (
            <form onSubmit={(e) => void flow.submit(e)} className={`space-y-4 ${methods.google || methods.github ? "" : "mt-6"}`}>
              {mode === "signUp" && <DarkField label="Your name" value={flow.name} onChange={flow.setName} autoComplete="name" placeholder="Shown on your cursor" />}
              <DarkField label="Email" type="email" required value={flow.email} onChange={flow.setEmail} autoComplete="email" placeholder="you@example.com" />
              {mode !== "forgot" && (
                <div>
                  <DarkField
                    label="Password"
                    type={showPassword ? "text" : "password"}
                    required
                    minLength={8}
                    value={flow.password}
                    onChange={flow.setPassword}
                    autoComplete={mode === "signUp" ? "new-password" : "current-password"}
                    placeholder={mode === "signUp" ? "At least 8 characters" : "Your password"}
                    after={
                      <button type="button" onClick={() => setShowPassword((v) => !v)} aria-label={showPassword ? "Hide password" : "Show password"} className="px-3 text-[12px] font-bold text-white/50 hover:text-white">
                        {showPassword ? "Hide" : "Show"}
                      </button>
                    }
                  />
                  {mode === "signUp" && <Strength password={flow.password} />}
                  {mode === "signIn" && methods.reset && (
                    <button type="button" onClick={() => setMode("forgot")} className="mt-2 text-[12px] font-semibold text-white/50 hover:text-white">
                      Forgot password?
                    </button>
                  )}
                </div>
              )}
              {(flow.error ?? (oauthFailed ? "That sign-in didn't go through. Try again, or use email." : undefined)) && (
                <p role="alert" className="rounded-xl border border-[#ff6b6b]/30 bg-[#ff6b6b]/10 px-3.5 py-2.5 text-[13px] font-semibold text-[#ffb4b4]">
                  {flow.error ?? "That sign-in didn't go through. Try again, or use email."}
                </p>
              )}
              <button
                type="submit"
                disabled={flow.busy}
                className="group relative flex h-12 w-full items-center justify-center gap-2 overflow-hidden rounded-full bg-white text-[15px] font-bold text-[#05060a] shadow-[0_0_50px_rgba(122,162,255,0.35)] transition-transform hover:-translate-y-0.5 disabled:opacity-70"
              >
                {flow.busy ? <span className="h-4 w-4 animate-spin rounded-full border-2 border-[#05060a]/30 border-t-[#05060a]" /> : copy.cta}
                {!flow.busy && <Icon name="back2" className="h-4 w-4 rotate-180 transition-transform group-hover:translate-x-1" />}
              </button>
            </form>
          )}

          {mode === "forgot" && (
            <button type="button" onClick={() => setMode("signIn")} className="mt-5 text-[13px] font-semibold text-[#9fb8ff] hover:text-white">
              ← Back to sign in
            </button>
          )}
        </motion.div>
      </AnimatePresence>

      <p className="mt-7 border-t border-white/10 pt-5 text-center text-[13px] text-white/50">
        Just looking?{" "}
        <a {...linkProps("/boards")} className="font-semibold text-white/80 underline-offset-4 hover:text-white hover:underline">
          Continue as a guest
        </a>
      </p>
    </>,
  );
}

function DarkField({
  label,
  value,
  onChange,
  after,
  ...props
}: { label: string; value: string; onChange: (v: string) => void; after?: ReactNode } & Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange">) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-[12px] font-semibold text-white/60">{label}</span>
      <span className="flex h-12 items-center rounded-2xl border border-white/10 bg-black/30 transition-colors focus-within:border-[#7aa2ff] focus-within:bg-black/40 focus-within:shadow-[0_0_0_4px_rgba(122,162,255,0.15)]">
        <input {...props} value={value} onChange={(e) => onChange(e.target.value)} className="h-full min-w-0 flex-1 bg-transparent px-4 text-[15px] text-white outline-none placeholder:text-white/25" />
        {after}
      </span>
    </label>
  );
}

/** A small strength hint while choosing a password (the server only requires 8+). */
function Strength({ password }: { password: string }) {
  if (!password) return null;
  const score = [password.length >= 8, password.length >= 12, /[a-z]/.test(password) && /[A-Z0-9]/.test(password), /[^A-Za-z0-9]/.test(password)].filter(Boolean).length;
  const label = ["Too short", "Okay", "Good", "Strong", "Very strong"][password.length < 8 ? 0 : score] ?? "";
  const colors = ["#ff6b6b", "#ffb84d", "#ffd84d", "#7ce0a3", "#3ddc97"];
  const shown = password.length < 8 ? 1 : score;
  return (
    <div className="mt-2 flex items-center gap-2">
      <div className="flex flex-1 gap-1">
        {[0, 1, 2, 3].map((i) => (
          <span key={i} className="h-1 flex-1 rounded-full transition-colors duration-300" style={{ background: i < shown ? colors[password.length < 8 ? 0 : score] : "rgba(255,255,255,0.1)" }} />
        ))}
      </div>
      <span className="w-20 text-right text-[11px] font-semibold text-white/50">{label}</span>
    </div>
  );
}
