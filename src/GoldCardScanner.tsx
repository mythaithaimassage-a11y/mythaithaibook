import { useEffect, useRef, useState } from 'react';
import { useTranslation } from './localization';
import { parseGoldCardLink } from './gold-card-scan';

type Props = {
  onSelect: (card: { cardId: string; token: string }) => void;
  onCancel: () => void;
  purpose?: 'enrollment' | 'appointment';
};

export default function GoldCardScanner({ onSelect, onCancel, purpose = 'enrollment' }: Props) {
  const { translate: tr } = useTranslation();
  const video = useRef<HTMLVideoElement>(null);
  const controller = useRef<AbortController | null>(null);
  const popup = useRef<Window | null>(null);
  const busy = useRef(false);
  const [cameraActive, setCameraActive] = useState(true);
  const [checking, setChecking] = useState(false);
  const [cardLink, setCardLink] = useState('');
  const [canvaLink, setCanvaLink] = useState('');
  const [waitingForCanva, setWaitingForCanva] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => () => {
    controller.current?.abort();
    popup.current?.close();
  }, []);

  const checkLink = async (value: string) => {
    if (busy.current) return;
    busy.current = true;
    setCameraActive(false);
    setCanvaLink('');
    setError('');
    let parsed;
    try {
      parsed = parseGoldCardLink(value, window.location.origin);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to read this Gold card.');
      busy.current = false;
      return;
    }
    if (parsed.kind === 'canva') {
      setCanvaLink(parsed.url);
      busy.current = false;
      return;
    }
    const request = new AbortController();
    controller.current = request;
    setChecking(true);
    try {
      const response = await fetch(`/api/booking?${new URLSearchParams({ view: 'loyalty-card', token: parsed.token })}`, {
        cache: 'no-store', signal: request.signal,
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Unable to check this Gold card.');
      if (data.access !== 'staff') throw new Error('Sign in as staff to use a Gold card.');
      if (purpose === 'enrollment' && data.card?.status !== 'unassigned') throw new Error('This Gold card is already assigned or unavailable. Scan an unassigned card.');
      if (purpose === 'appointment' && data.card?.status !== 'active') throw new Error('This Gold card is lost, unassigned or unavailable.');
      if (!data.card.cardId) throw new Error('This Gold card has no card ID. Contact the clinic.');
      onSelect({ cardId: data.card.cardId, token: parsed.token });
    } catch (failure) {
      if (!request.signal.aborted) setError(failure instanceof Error ? failure.message : 'Unable to check this Gold card.');
    } finally {
      busy.current = false;
      if (!request.signal.aborted) setChecking(false);
    }
  };

  useEffect(() => {
    if (!cameraActive) return;
    let active = true;
    let stream: MediaStream | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const start = async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera access is unavailable. Use HTTPS or paste the card link.');
        const { default: decodeQR } = await import('jsqr');
        if (!active) return;
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
        if (!active) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        const element = video.current;
        if (!element) throw new Error('Unable to start the camera.');
        element.srcObject = stream;
        await element.play();
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context) throw new Error('Unable to read camera frames.');
        const scan = () => {
          if (!active) return;
          try {
            if (element.readyState >= 2 && element.videoWidth && element.videoHeight) {
              const scale = Math.min(1, 960 / element.videoWidth);
              canvas.width = Math.round(element.videoWidth * scale);
              canvas.height = Math.round(element.videoHeight * scale);
              context.drawImage(element, 0, 0, canvas.width, canvas.height);
              const image = context.getImageData(0, 0, canvas.width, canvas.height);
              const result = decodeQR(image.data, image.width, image.height);
              if (result) {
                void checkLink(result.data);
                return;
              }
            }
            timer = setTimeout(scan, 250);
          } catch {
            setCameraActive(false);
            setError('Unable to read camera frames. Try again or paste the card link.');
          }
        };
        scan();
      } catch (failure) {
        if (!active) return;
        setCameraActive(false);
        setError(failure instanceof Error && failure.name === 'NotAllowedError'
          ? 'Camera permission was denied. Allow camera access or paste the card link.'
          : failure instanceof Error ? failure.message : 'Unable to start the camera.');
      }
    };
    void start();
    return () => {
      active = false;
      clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
      if (video.current) video.current.srcObject = null;
    };
  }, [cameraActive]);

  useEffect(() => {
    if (!waitingForCanva) return;
    const started = Date.now();
    const timer = setInterval(() => {
      const opened = popup.current;
      if (!opened || opened.closed) {
        setWaitingForCanva(false);
        setError('The card window was closed before the card link was found.');
        return;
      }
      try {
        const url = opened.location.href;
        if (opened.location.origin === window.location.origin && /^\/card\/[A-Za-z0-9_-]{43}\/?$/.test(opened.location.pathname)) {
          opened.close();
          popup.current = null;
          setWaitingForCanva(false);
          void checkLink(url);
          return;
        }
      } catch (failure) {
        if (!(failure instanceof DOMException) || failure.name !== 'SecurityError') {
          opened.close();
          popup.current = null;
          setWaitingForCanva(false);
          setError('Could not read the redirected card link. Open the card and paste its final link below.');
          return;
        }
      }
      if (Date.now() - started > 60000) {
        popup.current = null;
        setWaitingForCanva(false);
        setError('Could not read the redirected card link. Open the card and paste its final link below.');
      }
    }, 300);
    return () => clearInterval(timer);
  }, [waitingForCanva]);

  const openCanvaCard = () => {
    const opened = window.open('', '_blank');
    if (!opened) {
      setError('Allow pop-ups to open this Canva card, or paste its final card link below.');
      return;
    }
    try {
      opened.opener = null;
      opened.location.replace(canvaLink);
      popup.current = opened;
      setError('');
      setWaitingForCanva(true);
    } catch {
      opened.close();
      setError('Could not open the Canva card. Open the card and paste its final link below.');
    }
  };

  return (
    <div className="space-y-3 rounded-xl border border-amber-200 bg-amber-50 p-3">
      <p className="text-sm font-semibold text-stone-800">{tr('Scan the physical Gold card')}</p>
      {cameraActive && <><video ref={video} muted playsInline aria-label={tr('Gold card camera preview')} className="aspect-video w-full rounded-lg bg-stone-900 object-cover" /><p className="text-xs text-stone-600">{tr('Point the rear camera at the QR code on the card.')}</p></>}
      {checking && <p role="status" className="text-xs text-stone-700">{tr('Checking card…')}</p>}
      {canvaLink && <div className="space-y-2"><p className="text-xs text-stone-700">{tr('This card uses a Canva link. Open it to finish identifying the card, then return here.')}</p><button type="button" onClick={openCanvaCard} disabled={waitingForCanva} className="rounded-lg bg-amber-600 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">{waitingForCanva ? tr('Waiting for card link…') : tr('Open Canva card link')}</button></div>}
      {error && <p role="alert" className="text-xs text-red-800">{tr(error)}</p>}
      {!cameraActive && !checking && !waitingForCanva && <button type="button" onClick={() => { setError(''); setCanvaLink(''); setCameraActive(true); }} className="text-xs font-semibold text-amber-900 underline">{tr('Try camera again')}</button>}
      <label className="block text-xs font-semibold text-stone-700">{tr('Or paste the full card link')}
        <input type="url" value={cardLink} onChange={(event) => setCardLink(event.target.value)} placeholder="https://mythaithaibook.vercel.app/card/..." className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm font-normal" />
      </label>
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={!cardLink.trim() || checking || waitingForCanva} onClick={() => void checkLink(cardLink)} className="rounded-lg border border-amber-700 px-3 py-2 text-xs font-bold text-amber-900 disabled:opacity-50">{tr('Use card link')}</button>
        <button type="button" onClick={onCancel} className="rounded-lg border border-stone-300 bg-white px-3 py-2 text-xs">{tr(purpose === 'appointment' ? 'Cancel scan' : 'Continue without a physical card')}</button>
      </div>
    </div>
  );
}
