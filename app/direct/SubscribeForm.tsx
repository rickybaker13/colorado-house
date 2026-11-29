'use client';

import { useState } from 'react';

export default function SubscribeForm({ source }: { source: string }) {
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [website, setWebsite] = useState('');
  const [state, setState] = useState<'idle' | 'busy' | 'done'>('idle');
  const [error, setError] = useState('');

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setState('busy');
    setError('');
    const res = await fetch('/api/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, name, website, source }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(data.error || 'Something went wrong. Please try again.');
      setState('idle');
      return;
    }
    setState('done');
  }

  if (state === 'done') return <p className="text-sm text-green-400">You&apos;re on the list. Thanks, and see you in the mountains.</p>;

  const field = 'w-full px-4 py-3 bg-white/5 border border-white/10 rounded-lg text-snow text-sm placeholder:text-white/20 focus:outline-none focus:border-stone';
  return (
    <form onSubmit={submit} className="space-y-3">
      <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="First name (optional)" className={field} />
      <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" className={field} />
      <input type="text" tabIndex={-1} autoComplete="off" value={website} onChange={(e) => setWebsite(e.target.value)} className="hidden" aria-hidden="true" />
      {error && <p className="text-sm text-red-300">{error}</p>}
      <button type="submit" disabled={state === 'busy'} className="w-full py-3 rounded-xl bg-white/10 text-snow font-semibold disabled:opacity-50">
        {state === 'busy' ? 'Adding you…' : 'Add me to the list'}
      </button>
    </form>
  );
}
