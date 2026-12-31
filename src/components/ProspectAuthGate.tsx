"use client";

import { FormEvent, useState } from "react";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { ArrowRight, CheckCircle2, Eye, EyeOff, LockKeyhole, ShieldCheck } from "lucide-react";

export function ProspectAuthGate({ configured }: { configured: boolean }) {
  const router = useRouter();
  const [mode, setMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [registrationSecret, setRegistrationSecret] = useState("");
  const [message, setMessage] = useState("");
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitting(true);
    setMessage("");
    try {
      let registrationProof: { nonce: string; proof: string } | undefined;
      if (mode === "register") {
        if (password.length < 12) throw new Error("Password must be at least 12 characters.");
        if (password.length > 256) throw new Error("Password must be no more than 256 characters.");
        const challengeResponse = await fetch("/api/account/challenge", { method: "POST", cache: "no-store" });
        if (!challengeResponse.ok) {
          const error = await challengeResponse.json().catch(() => null) as { error?: string } | null;
          throw new Error(error?.error || "Could not start registration. Please try again.");
        }
        const { nonce } = await challengeResponse.json() as { nonce: string };
        const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(registrationSecret),
          { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
        const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(nonce)));
        registrationProof = { nonce, proof: Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("") };
      }
      const response = await fetch(`/api/account/${mode}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password, ...registrationProof }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Unable to continue");
      setPassword("");
      setShowPassword(false);
      setRegistrationSecret("");
      router.replace("/");
      router.refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Unable to continue");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="min-h-screen bg-[#0c0b13] text-[#f7f5fb]">
      <div className="mx-auto grid min-h-screen max-w-[1440px] lg:grid-cols-[1.08fr_0.92fr]">
        <section className="wb-auth-aside relative hidden overflow-hidden border-r border-white/10 px-12 py-12 lg:flex lg:flex-col lg:justify-between xl:px-20">
          <div className="relative flex items-center gap-3">
            <Image src="/warpbay-icon.svg" alt="WarpBay" width={42} height={42} className="rounded-xl" />
            <div><div className="text-xl font-semibold tracking-tight">WarpBay <span className="text-violet-300">Prospect</span></div><div className="text-[11px] tracking-[0.18em] text-white/45 uppercase">Lead intelligence</div></div>
          </div>
          <div className="relative max-w-[38rem]">
            <div className="mb-7 flex items-center gap-3 text-[11px] font-semibold uppercase tracking-[0.18em] text-violet-200/70"><span className="h-px w-8 bg-violet-300/50" /> Private research workspace</div>
            <h1 className="text-balance text-5xl font-medium leading-[1.09] tracking-tight xl:text-6xl">Find the companies worth contacting.</h1>
            <p className="mt-6 max-w-lg text-base leading-7 text-white/55">Screen company websites, review the evidence, and turn qualified prospects into your next conversations.</p>
            <div className="mt-12 grid max-w-lg gap-5 text-sm text-white/70">
              <div className="flex items-center gap-3"><CheckCircle2 size={18} className="text-emerald-300" /> Evidence-led company screening</div>
              <div className="flex items-center gap-3"><CheckCircle2 size={18} className="text-emerald-300" /> A ranked, searchable lead directory</div>
              <div className="flex items-center gap-3"><CheckCircle2 size={18} className="text-emerald-300" /> Private records for every account</div>
            </div>
          </div>
          <p className="relative text-xs text-white/35">WarpBay Prospect · A private place for better prospecting</p>
        </section>
        <section className="flex min-h-screen items-center justify-center px-6 py-12 sm:px-10">
          <div className="w-full max-w-[420px]">
            <div className="mb-12 flex items-center gap-3 lg:hidden"><Image src="/warpbay-icon.svg" alt="WarpBay" width={38} height={38} /><span className="text-lg font-semibold">WarpBay Prospect</span></div>
            <div className="mb-8 flex h-12 w-12 items-center justify-center rounded-2xl border border-violet-400/25 bg-violet-400/10 text-violet-200"><LockKeyhole size={22} /></div>
            <p className="mb-3 text-[10px] font-semibold uppercase tracking-[0.2em] text-violet-300/70">Secure workspace</p>
            <h2 className="text-3xl font-semibold tracking-tight">{mode === "login" ? "Welcome back" : "Create your account"}</h2>
            <p className="mt-2 text-sm leading-6 text-white/50">{mode === "login" ? "Sign in to your private Prospect workspace." : "Use the registration key provided by your administrator."}</p>
            {!configured ? <div role="alert" className="mt-8 rounded-xl border border-amber-400/30 bg-amber-400/10 p-4 text-sm text-amber-100">Account storage is not configured yet. Add the Neon database settings on the server.</div> : (
              <form onSubmit={(event) => void submit(event)} className="mt-9 space-y-5">
                <label className="block text-sm font-medium text-white/75">User ID or email
                  <input id="prospect-username" name="username" type="text" autoComplete="username" autoCapitalize="none" spellCheck={false} required minLength={3} maxLength={254} value={username} onChange={(event) => setUsername(event.target.value)} placeholder="your-user-id or email" className="mt-2 w-full rounded-xl border border-white/10 bg-white/[0.055] px-4 py-3 text-sm text-white outline-none placeholder:text-white/30 focus:border-violet-400/60" />
                </label>
                <div>
                  <label htmlFor="prospect-password" className="block text-sm font-medium text-white/75">Password</label>
                  <div className="relative mt-2">
                    <input id="prospect-password" name="password" type={showPassword ? "text" : "password"} autoComplete={mode === "login" ? "current-password" : "new-password"} required minLength={mode === "register" ? 12 : 1} value={password} onChange={(event) => setPassword(event.target.value)} onInvalid={(event) => { if (mode === "register" && event.currentTarget.validity.tooShort) setMessage("Password must be at least 12 characters."); }} placeholder={mode === "register" ? "At least 12 characters" : "Enter your password"} className="w-full rounded-xl border border-white/10 bg-white/[0.055] py-3 pl-4 pr-12 text-sm text-white outline-none placeholder:text-white/30 focus:border-violet-400/60" />
                    <button type="button" aria-label={showPassword ? "Hide password" : "Show password"} aria-pressed={showPassword} onClick={() => setShowPassword((visible) => !visible)} className="absolute inset-y-0 right-0 flex w-12 items-center justify-center rounded-r-xl text-white/45 transition hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet-400">
                      {showPassword ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}
                    </button>
                  </div>
                </div>
                {mode === "register" && <label className="block text-sm font-medium text-white/75">Registration key
                  <input type="password" autoComplete="off" required value={registrationSecret} onChange={(event) => setRegistrationSecret(event.target.value)} placeholder="Private registration key" className="mt-2 w-full rounded-xl border border-white/10 bg-white/[0.055] px-4 py-3 text-sm text-white outline-none placeholder:text-white/30 focus:border-violet-400/60" />
                </label>}
                {message && <p role="alert" className="rounded-lg border border-rose-400/25 bg-rose-400/10 px-3 py-2.5 text-sm text-rose-200">{message}</p>}
                <button disabled={submitting} type="submit" className="wb-btn-primary flex w-full items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm font-semibold disabled:opacity-60">{submitting ? "Please wait…" : mode === "login" ? "Sign in" : "Create account"}<ArrowRight size={16} /></button>
              </form>
            )}
            <div className="mt-7 flex items-center justify-between gap-3 border-t border-white/10 pt-6 text-sm text-white/45">
              <span>{mode === "login" ? "Have a registration key?" : "Already have an account?"}</span>
              <button type="button" onClick={() => { setMode(mode === "login" ? "register" : "login"); setShowPassword(false); setMessage(""); }} className="font-medium text-violet-300 hover:text-violet-200">{mode === "login" ? "Create account" : "Sign in"}</button>
            </div>
            <div className="mt-10 flex items-center gap-2 text-xs text-white/35"><ShieldCheck size={14} /> Your workspace is private to your account.</div>
          </div>
        </section>
      </div>
    </main>
  );
}
