'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import QRCode from 'qrcode';
import { Loader2 } from 'lucide-react';
import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser';

type Stage = 'checking' | 'unsupported' | 'computer' | 'setup' | 'approve';

const button = 'w-full py-3 rounded-xl bg-stone text-charcoal font-semibold disabled:opacity-50 flex items-center justify-center gap-2';
const link = 'text-white/60 underline underline-offset-2 hover:text-snow disabled:opacity-50';

/** Browsers built into other apps often can't ask for a phone unlock. Some say so in their name; many don't. */
const looksBuiltIn = () => {
  const ua = navigator.userAgent;
  return /; wv\)/.test(ua) || (/iPhone|iPad/.test(ua) && !/Safari\//.test(ua)) || /FBA[NV]|Instagram|Line\//.test(ua);
};
const refusedByPhone = (e: Error) => e.name === 'NotAllowedError' || e.name === 'AbortError';

/** How to get from an app's built-in browser to the phone's real one. */
function OpenInBrowser({ children }: { children: React.ReactNode }) {
  const [copied, setCopied] = useState('');
  const apple = /iPhone|iPad/.test(navigator.userAgent);
  return (
    <div role="alert" className="rounded-xl border border-amber-400/40 bg-amber-400/10 p-4 space-y-3 text-white/80">
      {children}
      <ol className="list-decimal pl-5 space-y-1">
        <li>
          {apple
            ? 'Look for a compass icon on this screen and tap it. That opens the page in Safari.'
            : 'Open the ⋮ menu on this screen and choose “Open in Chrome” or “Open in browser”.'}
        </li>
        <li>Can&apos;t find it? Copy the link and paste it into {apple ? 'Safari' : 'Chrome'}. Use a normal tab, not a private one.</li>
      </ol>
      <button
        type="button"
        className="px-4 py-2 rounded-lg bg-white/10 text-snow font-semibold"
        onClick={() =>
          Promise.resolve(navigator.clipboard?.writeText(window.location.href) ?? Promise.reject()).then(
            () => setCopied('Copied. Now paste it into your browser.'),
            () => setCopied(`Press and hold to copy: ${window.location.href}`),
          )
        }
      >
        Copy the link
      </button>
      {copied && <p className="break-all">{copied}</p>}
    </div>
  );
}

export default function ApproveOnPhone({ bookingId, token, termsHash }: { bookingId: string; token: string; termsHash: string }) {
  const router = useRouter();
  const [stage, setStage] = useState<Stage>('checking');
  const [passkeyId, setPasskeyId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [refused, setRefused] = useState(false);
  const [builtIn, setBuiltIn] = useState(false);
  const [qr, setQr] = useState('');

  useEffect(() => {
    const phone = window.matchMedia('(pointer: coarse)').matches;
    const next: Stage = !phone ? 'computer' : browserSupportsWebAuthn() ? 'setup' : 'unsupported';
    setStage(next);
    setBuiltIn(phone && looksBuiltIn());
    if (!phone) QRCode.toDataURL(window.location.href, { margin: 1, width: 220 }).then(setQr, () => {});
  }, []);

  // While the QR code is up, notice when the phone has finished.
  useEffect(() => {
    if (stage !== 'computer') return;
    const timer = setInterval(() => router.refresh(), 6000);
    const stop = setTimeout(() => clearInterval(timer), 15 * 60_000);
    return () => {
      clearInterval(timer);
      clearTimeout(stop);
    };
  }, [stage, router]);

  async function call(step: string, extra: Record<string, unknown> = {}) {
    const res = await fetch('/api/approval', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bookingId, token, step, ...extra }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Something went wrong. Please try again.');
    return data;
  }

  async function run(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setRefused(false);
    try {
      await work();
    } catch (err) {
      const e = err as Error;
      // The phone gives the same answer for "you cancelled" and "this browser isn't allowed to ask".
      if (refusedByPhone(e)) setRefused(true);
      else setError(e.name === 'InvalidStateError' ? 'This device is already set up. Use “I approved a stay here before” below.' : e.message);
    } finally {
      setBusy(false);
    }
  }

  async function sign(passkey?: string) {
    const { challengeId, options } = await call('approve-options', { termsHash, passkeyId: passkey });
    const response = await startAuthentication({ optionsJSON: options });
    await call('approve', { challengeId, response });
    router.refresh();
  }

  const setUp = () =>
    run(async () => {
      const { challengeId, options } = await call('setup-options', { termsHash });
      const response = await startRegistration({ optionsJSON: options });
      const done = await call('setup', { challengeId, response });
      setPasskeyId(done.passkeyId);
      setStage('approve');
      // Go straight on to the approval. Some phones want a fresh tap first; then the button below finishes it.
      await sign(done.passkeyId).catch((err: Error) => {
        if (!refusedByPhone(err)) throw err;
      });
    });

  const approve = () => run(() => sign(passkeyId));

  const spinner = busy && <Loader2 size={16} className="animate-spin" />;

  return (
    <div className="space-y-3">
      {stage === 'checking' && <p className="text-white/50">One moment…</p>}

      {stage === 'unsupported' && (
        <OpenInBrowser>
          <p className="text-snow font-semibold">Open this page in your phone&apos;s browser to approve</p>
          <p>It&apos;s open inside another app right now, and that app can&apos;t ask for your unlock.</p>
        </OpenInBrowser>
      )}

      {builtIn && !refused && (stage === 'setup' || stage === 'approve') && (
        <OpenInBrowser>
          <p className="text-snow font-semibold">Open this page in your phone&apos;s browser first</p>
          <p>It looks like it&apos;s open inside another app, which often can&apos;t ask for your unlock.</p>
        </OpenInBrowser>
      )}

      {stage === 'computer' && (
        <div className="flex flex-col sm:flex-row gap-5 sm:items-center">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {qr && <img src={qr} alt="QR code that opens this page on your phone" width={160} height={160} className="rounded-lg self-center" />}
          <div className="space-y-3">
            <p className="text-white/70">Scan this with your phone&apos;s camera to approve there. This page updates by itself.</p>
            <button type="button" className={link} onClick={() => setStage(browserSupportsWebAuthn() ? 'setup' : 'unsupported')}>
              Use this computer&apos;s unlock instead
            </button>
          </div>
        </div>
      )}

      {stage === 'setup' && (
        <>
          <p className="text-white/70">
            You approve with your face, fingerprint or passcode. The first time, your phone asks twice: once to save a passkey for this site (choose Continue), and once to approve. We never see your face or fingerprint.
          </p>
          <button type="button" className={button} disabled={busy} onClick={setUp}>
            {spinner} Approve this stay
          </button>
          <button type="button" className={link} disabled={busy} onClick={() => { setPasskeyId(undefined); setError(''); setRefused(false); setStage('approve'); }}>
            I approved a stay here before
          </button>
        </>
      )}

      {stage === 'approve' && (
        <>
          <p className="text-white/70">
            {passkeyId ? 'Almost done: unlock once more to approve. ' : ''}Your unlock approves the stay, price and terms shown here. It doesn&apos;t charge anything.
          </p>
          <button type="button" className={button} disabled={busy} onClick={approve}>
            {spinner} {passkeyId ? 'Finish approving' : 'Approve this stay'}
          </button>
          {!passkeyId && (
            <button type="button" className={link} disabled={busy} onClick={() => { setError(''); setRefused(false); setStage('setup'); }}>
              This is my first time
            </button>
          )}
        </>
      )}

      {refused && (
        <OpenInBrowser>
          <p className="text-snow font-semibold">Nothing was approved</p>
          <p>If you cancelled, just tap the button again. If your phone never asked you to unlock, this page is probably open inside another app that can&apos;t do that. To fix it:</p>
        </OpenInBrowser>
      )}
      {error && <p role="alert" className="text-red-300">{error}</p>}
    </div>
  );
}
