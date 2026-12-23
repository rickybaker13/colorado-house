'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import QRCode from 'qrcode';
import { Loader2 } from 'lucide-react';
import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser';

type Stage = 'checking' | 'unsupported' | 'computer' | 'setup' | 'approve';

const button = 'w-full py-3 rounded-xl bg-stone text-charcoal font-semibold disabled:opacity-50 flex items-center justify-center gap-2';
const link = 'text-white/60 underline underline-offset-2 hover:text-snow disabled:opacity-50';

export default function ApproveOnPhone({ bookingId, token, termsHash }: { bookingId: string; token: string; termsHash: string }) {
  const router = useRouter();
  const [stage, setStage] = useState<Stage>('checking');
  const [passkeyId, setPasskeyId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [qr, setQr] = useState('');

  useEffect(() => {
    const phone = window.matchMedia('(pointer: coarse)').matches;
    const next: Stage = !phone ? 'computer' : browserSupportsWebAuthn() ? 'setup' : 'unsupported';
    setStage(next);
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
    try {
      await work();
    } catch (err) {
      const e = err as Error;
      setError(
        e.name === 'NotAllowedError' || e.name === 'AbortError'
          ? 'The unlock was cancelled or timed out. Nothing was approved. Tap to try again.'
          : e.name === 'InvalidStateError'
            ? 'This phone is already set up. Use “I already set up this phone” below.'
            : e.message,
      );
    } finally {
      setBusy(false);
    }
  }

  const setUp = () =>
    run(async () => {
      const { challengeId, options } = await call('setup-options', { termsHash });
      const response = await startRegistration({ optionsJSON: options });
      const done = await call('setup', { challengeId, response });
      setPasskeyId(done.passkeyId);
      setStage('approve');
    });

  const approve = () =>
    run(async () => {
      const { challengeId, options } = await call('approve-options', { termsHash, passkeyId });
      const response = await startAuthentication({ optionsJSON: options });
      await call('approve', { challengeId, response });
      router.refresh();
    });

  const spinner = busy && <Loader2 size={16} className="animate-spin" />;

  return (
    <div className="space-y-3">
      {stage === 'checking' && <p className="text-white/50">One moment…</p>}

      {stage === 'unsupported' && (
        <p className="text-amber-300">
          This browser can&apos;t ask for your phone unlock. Copy this page&apos;s link and open it in Safari or Chrome.
        </p>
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
            You&apos;ll unlock twice, with your face, fingerprint or passcode: once to set up this device, and once to approve. We never see your face or fingerprint.
          </p>
          <button type="button" className={button} disabled={busy} onClick={setUp}>
            {spinner} Step 1 of 2: Set up this device
          </button>
          <button type="button" className={link} disabled={busy} onClick={() => { setPasskeyId(undefined); setError(''); setStage('approve'); }}>
            I already set up this phone
          </button>
        </>
      )}

      {stage === 'approve' && (
        <>
          <p className="text-white/70">Your unlock approves the stay, price and terms shown here. It doesn&apos;t charge anything.</p>
          <button type="button" className={button} disabled={busy} onClick={approve}>
            {spinner} {passkeyId ? 'Step 2 of 2: Approve this stay' : 'Approve this stay'}
          </button>
          {!passkeyId && (
            <button type="button" className={link} disabled={busy} onClick={() => { setError(''); setStage('setup'); }}>
              Set up this device instead
            </button>
          )}
        </>
      )}

      {error && <p role="alert" className="text-red-300">{error}</p>}
    </div>
  );
}
