import React, { useState, useEffect, useRef } from 'react';
import axios from 'axios';
import { BrowserRouter as Router, Routes, Route, Navigate, useNavigate, Link } from 'react-router-dom';
import { buildSalesReport, downloadSalesReportCsv, downloadSalesReportExcel, itemLabel, paymentLabel } from './salesReport';

// Prevent infinite hangs on requests if Render goes down (60 sec max to allow cold-starts)
axios.defaults.timeout = 60000;

// 1. Intelligent Backend URL Resolver (Prevents the port 8000 Vercel infinite hang)
let BACKEND_URL = import.meta.env.VITE_API_URL;
if (!BACKEND_URL || BACKEND_URL.includes('vercel.app')) {
  if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
    BACKEND_URL = 'http://localhost:8000';
  } else {
    // Hard-fallback to your live Render backend if Vercel ENV is missing
    BACKEND_URL = 'https://fleurettesdajkdhashjkdasfjadsfa.onrender.com';
  }
}

// 2. Safely format the API route
const API_BASE = BACKEND_URL.endsWith('/') ? `${BACKEND_URL}api/` : `${BACKEND_URL}/api/`;

// 2b. ADMIN LOGIN TOKENS. The backend issues an access token (1 hour) and a refresh token (7 days);
// every API request sends the access token, and an expired one is renewed once before giving up.
// The tokens live in sessionStorage, so closing the tab or browser logs the admin out.
const AUTH_ACCESS_KEY = 'fleurette_access';
const AUTH_REFRESH_KEY = 'fleurette_refresh';
const readStore = (key) => { try { return sessionStorage.getItem(key); } catch { return null; } };
const writeStore = (key, value) => { try { sessionStorage.setItem(key, value); } catch { /* storage unavailable */ } };
const clearAuth = () => {
  try { [AUTH_ACCESS_KEY, AUTH_REFRESH_KEY, 'isAdmin'].forEach(k => sessionStorage.removeItem(k)); } catch { /* storage unavailable */ }
};
// Logins saved by older versions stayed for 7 days in localStorage; remove them.
try { [AUTH_ACCESS_KEY, AUTH_REFRESH_KEY, 'isAdmin'].forEach(k => localStorage.removeItem(k)); } catch { /* storage unavailable */ }
const isLoggedIn = () => !!(readStore(AUTH_ACCESS_KEY) || readStore(AUTH_REFRESH_KEY));
const isAuthUrl = (url) => String(url || '').includes('auth/token');

axios.interceptors.request.use(config => {
  const token = readStore(AUTH_ACCESS_KEY);
  if (token && String(config.url || '').startsWith(API_BASE) && !isAuthUrl(config.url)) {
    config.headers = config.headers || {};
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

let refreshInFlight = null;
axios.interceptors.response.use(response => response, async error => {
  const original = error.config;
  if (error.response?.status === 401 && original && !original._retried && !isAuthUrl(original.url)) {
    original._retried = true;
    const refresh = readStore(AUTH_REFRESH_KEY);
    if (refresh) {
      try {
        refreshInFlight = refreshInFlight || axios.post(`${API_BASE}auth/token/refresh/`, { refresh }).finally(() => { refreshInFlight = null; });
        const { data } = await refreshInFlight;
        writeStore(AUTH_ACCESS_KEY, data.access);
        if (data.refresh) writeStore(AUTH_REFRESH_KEY, data.refresh);
        original.headers = original.headers || {};
        original.headers.Authorization = `Bearer ${data.access}`;
        return axios(original);
      } catch { /* refresh failed: fall through to logging out */ }
    }
    clearAuth();
    if (window.location.pathname.startsWith('/admin')) window.location.assign('/login');
  }
  return Promise.reject(error);
});

// 3. Ultra-Safe Image Formatter
const formatImageUrl = (url) => {
  if (!url) return null;
  if (typeof url === 'object' && url.url) url = String(url.url);
  if (typeof url !== 'string') return null;
  
  url = url.trim();
  
  if (url.includes('cloudinary.com')) {
    const pureUrl = url.replace(/^https?:\/\//, '').replace(/^\/\//, '');
    return `https://${pureUrl}`;
  }

  if (url.startsWith('http://') || url.startsWith('https://')) return url;
  if (url.startsWith('//')) return `https:${url}`;

  let hostUrl = BACKEND_URL.endsWith('/') ? BACKEND_URL.slice(0, -1) : BACKEND_URL;
  if (hostUrl.endsWith('/api')) hostUrl = hostUrl.slice(0, -4);
  
  if (url.startsWith(hostUrl)) return url;
  return url.startsWith('/') ? `${hostUrl}${url}` : `${hostUrl}/${url}`;
};

// 3b. EXTRA PHOTOS. Each garment has a main photo (image) plus optional extra photos (photos[]).
const formatPhotos = (photos) => (Array.isArray(photos) ? photos : [])
  .map(ph => ({ ...ph, image: formatImageUrl(ph?.image) }))
  .filter(ph => ph.image);

// Every photo of a colour variant, main photo first, then extras from each of its batches (no repeats).
const variantPhotoUrls = (variant) => {
  const urls = [];
  const add = (url) => { if (url && !urls.includes(url)) urls.push(url); };
  add(variant?.image);
  (variant?.underlying_garments || [variant]).forEach(g => {
    add(g?.image);
    (g?.photos || []).forEach(ph => add(ph?.image));
  });
  return urls;
};

// Shrinks a photo on this device before upload (longest side 1600 px, JPEG), so uploads and pages stay fast.
const shrinkImageFile = (file, maxSide = 1600) => new Promise(resolve => {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(blob => {
      URL.revokeObjectURL(url);
      resolve(blob ? new File([blob], `${String(file.name || 'photo').replace(/\.[^.]+$/, '')}.jpg`, { type: 'image/jpeg' }) : file);
    }, 'image/jpeg', 0.85);
  };
  img.onerror = () => { URL.revokeObjectURL(url); resolve(file); };
  img.src = url;
});

// Full-screen photo viewer: arrows (or keyboard arrows) move between photos; clicking outside closes it.
function PhotoViewer({ photos, startIndex = 0, onClose }) {
  const [index, setIndex] = useState(startIndex);
  const count = photos.length;
  const go = (step) => setIndex(i => (i + step + count) % count);
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowRight' && count > 1) setIndex(i => (i + 1) % count);
      if (e.key === 'ArrowLeft' && count > 1) setIndex(i => (i - 1 + count) % count);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [count, onClose]);
  if (count === 0) return null;
  return (
    <div onClick={onClose} className="fixed inset-0 bg-black/85 backdrop-blur-md flex items-center justify-center p-4 z-[60] cursor-pointer animate-fade-in">
      <div className="relative max-w-4xl w-full max-h-[92vh] flex flex-col items-center">
        <div className="relative w-full flex items-center justify-center">
          <img src={photos[index]} alt={`Photo ${index + 1} of ${count}`} onClick={(e) => e.stopPropagation()} className="max-w-full max-h-[74vh] object-contain rounded-3xl shadow-2xl border-2 border-white/20 cursor-default" />
          {count > 1 && (
            <>
              <button type="button" onClick={(e) => { e.stopPropagation(); go(-1); }} aria-label="Previous photo" className="absolute left-1 sm:left-3 top-1/2 -translate-y-1/2 w-11 h-11 rounded-full bg-white/90 hover:bg-white text-stone-900 font-black text-xl shadow-lg">‹</button>
              <button type="button" onClick={(e) => { e.stopPropagation(); go(1); }} aria-label="Next photo" className="absolute right-1 sm:right-3 top-1/2 -translate-y-1/2 w-11 h-11 rounded-full bg-white/90 hover:bg-white text-stone-900 font-black text-xl shadow-lg">›</button>
            </>
          )}
        </div>
        {count > 1 && (
          <div className="flex gap-2 mt-3 overflow-x-auto max-w-full px-1 py-1" onClick={(e) => e.stopPropagation()}>
            {photos.map((url, i) => (
              <button key={`thumb-${i}`} type="button" onClick={() => setIndex(i)} className={`w-14 h-14 rounded-lg overflow-hidden shrink-0 border-2 transition ${i === index ? 'border-pink-500' : 'border-white/20 opacity-60 hover:opacity-100'}`}>
                <img src={url} alt={`Thumbnail ${i + 1}`} className="w-full h-full object-cover" />
              </button>
            ))}
          </div>
        )}
        <button type="button" onClick={(e) => { e.stopPropagation(); onClose(); }} aria-label="Close photo" className="text-white/80 hover:text-white text-xs mt-3 font-semibold bg-white/10 hover:bg-white/20 px-4 py-1.5 rounded-full border border-white/10 transition">
          {count > 1 ? `${index + 1} / ${count} · ` : ''}✖ Click outside the photo to close
        </button>
      </div>
    </div>
  );
}

// Open eye (visible to customers) or crossed-out eye (hidden from customers).
function VisibilityIcon({ hidden, className = 'w-4 h-4' }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
      {hidden && <path d="M4 20 20 4" strokeWidth="2.5" />}
    </svg>
  );
}

// Filters button with a dropdown panel of option groups; closes when clicking outside it.
// groups: [{ label, value, onChange, options: [[value, text], ...] }]; 'All' means a group is not filtering.
function FiltersButton({ groups, onClear, buttonClassName = 'px-4 py-2 rounded-xl text-sm' }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);
  useEffect(() => {
    if (!open) return;
    const close = (e) => { if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  const activeCount = groups.filter(g => g.value !== 'All').length;
  return (
    <div className="relative shrink-0" ref={rootRef}>
      <button type="button" onClick={() => setOpen(v => !v)} className={`flex items-center gap-2 border font-black shadow-sm transition ${buttonClassName} ${activeCount > 0 ? 'bg-pink-600 border-pink-600 text-white' : 'bg-white border-stone-300 text-stone-700 hover:bg-stone-50'}`}>
        Filters
        {activeCount > 0 && <span className="bg-white text-pink-600 text-[10px] font-black rounded-full w-5 h-5 flex items-center justify-center">{activeCount}</span>}
        <span className="text-[10px]">{open ? '▲' : '▼'}</span>
      </button>
      {open && (
        <div className="absolute right-0 top-full mt-2 w-72 max-w-[85vw] bg-white rounded-2xl shadow-xl border border-stone-200 p-4 z-30 space-y-4 text-left">
          {groups.map(g => (
            <div key={`filter-group-${g.label}`}>
              <span className="block text-[11px] font-extrabold text-stone-400 uppercase tracking-widest mb-2">{g.label}</span>
              <div className="flex flex-wrap gap-1.5">
                {g.options.map(([value, text]) => (
                  <button key={`${g.label}-${value}`} type="button" onClick={() => g.onChange(value)} className={`px-3 py-1.5 rounded-full text-[11px] font-black uppercase tracking-wider border transition ${g.value === value ? 'bg-pink-600 border-pink-600 text-white' : 'bg-[#f9f6f0] border-stone-200 text-stone-600 hover:bg-stone-100'}`}>
                    {text}
                  </button>
                ))}
              </div>
            </div>
          ))}
          <div className="flex justify-between items-center pt-3 border-t border-stone-100">
            <button type="button" onClick={onClear} className="text-xs font-extrabold text-stone-500 hover:text-pink-600 transition">Clear all</button>
            <button type="button" onClick={() => setOpen(false)} className="bg-stone-900 hover:bg-black text-white text-xs font-black px-4 py-1.5 rounded-lg transition">Done</button>
          </div>
        </div>
      )}
    </div>
  );
}

// 4. Strict JSON Array Parser
const parseSafeArray = (data) => {
  if (Array.isArray(data)) return data;
  if (typeof data === 'string') {
    try {
      const parsed = JSON.parse(data);
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      return [];
    }
  }
  return [];
};

// 4b. DISPLAY LABEL FOR SIZES. The stored size stays 'XL' (so existing stock and sales still match);
// it is only shown as 'FS' in the UI.
const displaySize = (size) => (String(size ?? '') === 'XL' ? 'FS' : String(size ?? ''));

const SIZE_FILTER_OPTIONS = ['All', 'S', 'M', 'L', 'XL'].map(size => [size, size === 'All' ? 'All' : displaySize(size)]);

// 5. Get accurate Local Date String (YYYY-MM-DD)
const getLocalDate = () => {
  const today = new Date();
  const yyyy = today.getFullYear();
  const mm = String(today.getMonth() + 1).padStart(2, '0');
  const dd = String(today.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
};

// Style name used for grouping: case and surrounding spaces are ignored.
const normNameKey = (name) => String(name ?? '').trim().toLowerCase();

// One entry per style name (first spelling wins), in alphabetical order, for name dropdowns.
const uniqueByName = (names) => {
  const seen = new Set();
  return (names || []).map(n => String(n ?? '').trim()).filter(n => {
    const key = n.toLowerCase();
    if (!n || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
};

// Colour used for grouping: blank, missing and the 'N/A' placeholder all mean "no colour".
const normColorKey = (color) => {
  const v = String(color ?? '').trim().toLowerCase();
  return v === 'n/a' ? '' : v;
};

// 6. VISUAL MERGER FOR DUPLICATE STYLES ACROSS BATCHES
const mergeGarments = (garmentsList) => {
  const mergedMap = {};
  
  (garmentsList || []).forEach(g => {
    const key = `${String(g?.name || '').trim().toLowerCase()}-${normColorKey(g?.color)}-${String(g?.category || '').trim().toLowerCase()}`;
    
    if (!mergedMap[key]) {
      mergedMap[key] = {
        ...g,
        underlying_garments: [g],
        total_pieces: 0,
        total_potential_profit: 0,
        merged_sizes: { S: 0, M: 0, L: 0, XL: 0 }
      };
    } else {
      mergedMap[key].underlying_garments.push(g);
      if (!mergedMap[key].image && g.image) {
        mergedMap[key].image = g.image;
      }
      if (!mergedMap[key].description && g.description) mergedMap[key].description = g.description;
    }
    
    mergedMap[key].total_pieces += (parseInt(g.total_pieces) || 0);
    mergedMap[key].total_potential_profit += (parseFloat(g.total_potential_profit) || 0);
    
    parseSafeArray(g.sizes).forEach(s => {
      mergedMap[key].merged_sizes[s.size] = (mergedMap[key].merged_sizes[s.size] || 0) + (parseInt(s.quantity) || 0);
    });
  });

  return Object.values(mergedMap).map(m => {
    m.sizes = Object.keys(m.merged_sizes).map(size => ({
      size: size,
      quantity: m.merged_sizes[size]
    }));
    m.underlying_garments.sort((a, b) => a.id - b.id);
    // Every piece sells at the newest batch's price (pieces still come out of the oldest batch first).
    m.selling_price = m.underlying_garments[m.underlying_garments.length - 1].selling_price;
    // Profit estimates follow the same rule: each piece at that price, against its own batch's cost.
    // The next piece sold comes from the oldest batch with stock left. (Not for the public catalogue
    // or staff accounts, which get no costs.)
    if (m.underlying_garments.every(g => g.cost_price !== undefined && g.cost_price !== null)) {
      const price = parseFloat(m.selling_price) || 0;
      const left = (g) => parseInt(g.total_pieces) || 0;
      const next = m.underlying_garments.find(g => left(g) > 0) || m.underlying_garments[m.underlying_garments.length - 1];
      m.next_cost = parseFloat(next.cost_price) || 0;
      m.profit_per_piece = price - m.next_cost;
      m.total_potential_profit = m.underlying_garments.reduce((sum, g) => sum + left(g) * (price - (parseFloat(g.cost_price) || 0)), 0);
    }
    return m;
  });
};

// 7. ATOMIC FIFO/LIFO STOCK HELPERS (server-side, transactional — see GarmentViewSet.fifo_deduct/fifo_restore)
// strict=true (sales): fails as a whole if total stock across batches can't cover the request.
// strict=false (pre-order reservations): deducts whatever is available, even zero, and never errors.
const fifoDeduct = ({ name, color, category, size, quantity, is_sale = false, strict = true, discount = 0, promo_code = '' }) =>
  axios.post(`${API_BASE}garments/fifo-deduct/`, { name, color, category, size, quantity, is_sale, strict, discount, promo_code }).then(r => r.data);

const fifoRestore = ({ name, color, category, size, quantity }) =>
  axios.post(`${API_BASE}garments/fifo-restore/`, { name, color, category, size, quantity }).then(r => r.data);

// 'N/A' is a display-only placeholder for "no color set" (see buildPreOrderPayload) — garments
// with no color actually store an empty/null color, so it must be normalized back to '' before
// being used to match a garment via fifoDeduct/fifoRestore, or the lookup silently finds nothing.
const matchColor = (color) => (!color || color === 'N/A' ? '' : color);

// 8. One line item within a (possibly multi-item) pre-order
const emptyPreOrderItem = () => ({ item_name: '', size: '', color: '', quantity: 1 });
// Time of day a record was saved, always in shop time. Blank on records from before times were saved.
const recordedTime = (value) => {
  const time = new Date(value || NaN);
  return isNaN(time) ? '' : time.toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Manila' });
};

const NO_PROMO = { promo_code: '', discount_type: 'amount', discount_value: '' };
const SPLIT_PAYMENT = 'Split Payment';
const PAYMENT_METHODS = ['GCash', 'Maya', 'GoTyme', 'Cash', 'Installment', SPLIT_PAYMENT];
const SPLIT_METHODS = ['GCash', 'Maya', 'GoTyme', 'Cash'];
const splitRows = (split) => {
  const rows = parseSafeArray(split);
  return rows.length === 2 ? rows : [{ method: '', amount: '' }, { method: '', amount: '' }];
};
const splitPayload = (method, split) => (method === SPLIT_PAYMENT
  ? splitRows(split).map(p => ({ method: p.method, amount: (parseFloat(p.amount) || 0).toFixed(2) }))
  : []);
const cents = (value) => Math.round((parseFloat(value) || 0) * 100);
const splitSum = (split) => splitRows(split).reduce((sum, p) => sum + cents(p.amount), 0) / 100;
// What is wrong with a split that has to add up to total, or '' when it is fine.
const splitPaymentError = (split, total) => {
  const rows = splitRows(split);
  if (rows.some(p => !p.method)) return 'Choose both modes of payment for the split.';
  if (rows[0].method === rows[1].method) return 'Choose two different modes of payment for the split.';
  if (rows.some(p => cents(p.amount) <= 0)) return 'Enter the amount for both split payments.';
  if (cents(splitSum(rows)) !== cents(total)) return `The two amounts add up to ₱${splitSum(rows).toFixed(2)}, but they need to add up to ₱${total.toFixed(2)}.`;
  return '';
};

// Mode of payment picker for sales and pre-orders.
const PaymentMethodSelect = ({ value, onChange, methods = PAYMENT_METHODS, label = 'Mode of payment' }) => (
  <select aria-label={label} value={value || ''} onChange={(e) => onChange(e.target.value)} className="w-full border border-stone-300 rounded-lg px-3 py-2 text-sm font-bold text-stone-800 bg-[#f9f6f0] focus:outline-none focus:ring-2 focus:ring-pink-500">
    <option value="">Not selected</option>
    {methods.map(method => <option key={method} value={method}>{method}</option>)}
  </select>
);

// The two payments of a Split Payment. Typing the first amount fills the second with what is left.
const SplitPaymentFields = ({ value, total, totalLabel, onChange }) => {
  const rows = splitRows(value);
  const setRow = (index, change) => onChange(rows.map((row, i) => (i === index ? { ...row, ...change } : row)));
  const setFirstAmount = (amount) => {
    const left = (cents(total) - cents(amount)) / 100;
    onChange([{ ...rows[0], amount }, { ...rows[1], amount: amount !== '' && left > 0 ? left.toFixed(2) : '' }]);
  };
  const matches = cents(splitSum(rows)) === cents(total);
  return (
    <div className="mt-2 space-y-2 bg-[#f9f6f0] border border-stone-200 rounded-xl p-3">
      {rows.map((row, i) => (
        <div key={i} className="grid grid-cols-2 gap-2">
          <div>
            <label className="block text-[10px] font-bold text-stone-600 uppercase mb-1">Payment {i + 1}</label>
            <PaymentMethodSelect label={`Split method ${i + 1}`} methods={SPLIT_METHODS} value={row.method} onChange={(method) => setRow(i, { method })} />
          </div>
          <div>
            <label className="block text-[10px] font-bold text-stone-600 uppercase mb-1">Amount (₱)</label>
            <input type="number" min="0" step="0.01" placeholder="0.00" aria-label={`Split amount ${i + 1}`} value={row.amount} onChange={(e) => (i === 0 ? setFirstAmount(e.target.value) : setRow(1, { amount: e.target.value }))} className="w-full border border-stone-300 rounded-lg px-3 py-2 text-sm font-black text-emerald-600 bg-white focus:outline-none focus:ring-2 focus:ring-pink-500" />
          </div>
        </div>
      ))}
      <p data-test="split-sum" className={`text-[11px] font-black ${matches ? 'text-emerald-600' : 'text-rose-600'}`}>
        ₱{splitSum(rows).toFixed(2)} of ₱{total.toFixed(2)} {totalLabel}
      </p>
    </div>
  );
};

const PaymentBadge = ({ method, split, className = '' }) => method ? (
  <span className={`block w-fit bg-stone-100 text-stone-600 border border-stone-200 text-[10px] font-black px-2 py-0.5 rounded-md ${className}`}>Paid via {paymentLabel(method, split)}</span>
) : null;

// The pop-up event a sale was made at, shown under the sale.
const PopupBadge = ({ name, className = '' }) => name ? (
  <span className={`block w-fit bg-[#eae4dc] text-stone-800 border border-[#ddd5cc] text-[10px] font-black px-2 py-0.5 rounded-md ${className}`}>Sold at {name}</span>
) : null;

// Today's Vietnamese dong to peso rate. Free sources, updated once a day, tried in order; the rate is
// kept for an hour. fetch (not axios) so the admin's login never goes to these sites.
const VND_RATE_SOURCES = [
  ['https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/vnd.json', d => ({ rate: d?.vnd?.php, date: d?.date })],
  ['https://latest.currency-api.pages.dev/v1/currencies/vnd.json', d => ({ rate: d?.vnd?.php, date: d?.date })],
  ['https://open.er-api.com/v6/latest/VND', d => ({ rate: d?.rates?.PHP, date: d?.time_last_update_unix ? new Date(d.time_last_update_unix * 1000).toISOString().slice(0, 10) : '' })],
];
let vndRateCache = null;
const fetchVndRate = () => {
  if (vndRateCache && Date.now() - vndRateCache.at < 60 * 60 * 1000) return vndRateCache.promise;
  const promise = (async () => {
    for (const [url, read] of VND_RATE_SOURCES) {
      try {
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) continue;
        const { rate, date } = read(await res.json());
        if (Number.isFinite(rate) && rate > 0) return { rate, date };
      } catch { /* try the next source */ }
    }
    throw new Error('No exchange rate available');
  })();
  vndRateCache = { promise, at: Date.now() };
  promise.catch(() => { vndRateCache = null; });
  return promise;
};

// { status: 'loading' | 'ok' | 'error', rate, date, retry } for the VND field.
function useVndRate() {
  const [state, setState] = useState({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setState({ status: 'loading' });
    fetchVndRate().then(r => { if (live) setState({ status: 'ok', ...r }); }).catch(() => { if (live) setState({ status: 'error' }); });
    return () => { live = false; };
  }, [attempt]);
  return { ...state, retry: () => setAttempt(a => a + 1) };
}

const vndToPeso = (vnd, rate) => {
  const v = parseFloat(vnd);
  return isNaN(v) || !rate ? '' : (Math.round(v * rate * 100) / 100).toFixed(2);
};

// The tax added on an item's base price when Add tax is ticked (the server only accepts this rate).
const COST_TAX_PERCENT = 8;

// Cost price with the tax added on the base price, to the centavo; null until the base is a number.
const taxedCost = (base) => {
  const b = parseFloat(base);
  return isNaN(b) ? null : Math.round((b * (100 + COST_TAX_PERCENT) / 100 + Number.EPSILON) * 100) / 100;
};

// The cost fields sent to the server. With Add tax, the base price and the tax % (the server works out
// the cost price from them). A blank cost price is left out, or sent as fallback when one is given.
const appendCostFields = (formData, item, fallback) => {
  if (item.tax_on) {
    formData.append('cost_price', taxedCost(item.cost_price) ?? '');
    formData.append('cost_base', item.cost_price);
    formData.append('cost_tax_percent', COST_TAX_PERCENT);
  } else if (item.cost_price !== '' && item.cost_price != null) {
    formData.append('cost_price', item.cost_price);
    formData.append('cost_tax_percent', '');
  } else if (fallback !== undefined) {
    formData.append('cost_price', fallback);
  }
};

// Tax fields for a form, from a saved item: with tax, the box is ticked and the price shown is the base.
const costFormFields = (item) => (item?.cost_tax_percent != null
  ? { cost_price: item.cost_base ?? '', tax_on: true, cost_vnd: '' }
  : { cost_price: item?.cost_price ?? '', tax_on: false, cost_vnd: '' });

// The price in Vietnamese dong, turned into pesos with today's rate and put in the peso price.
function VndPriceInput({ item, onChange, label, input }) {
  const fx = useVndRate();
  const amount = parseFloat(item.cost_vnd);
  return (
    <div className="mb-2">
      <label className={label}>Base Price (VND) <span className="normal-case text-stone-400">(optional)</span></label>
      <input
        type="number" step="1" min="0" aria-label="Base price in VND" disabled={fx.status !== 'ok'}
        placeholder={fx.status === 'loading' ? 'Getting today\'s rate…' : fx.status === 'error' ? 'Rate not available' : 'e.g. 250000'}
        value={item.cost_vnd ?? ''}
        onChange={(e) => onChange({ cost_vnd: e.target.value, cost_price: vndToPeso(e.target.value, fx.rate) })}
        className={`${input} disabled:opacity-60`}
      />
      {fx.status === 'ok' && (
        <p className="text-[11px] font-bold text-stone-500 mt-1">
          {amount > 0 ? <span className="text-pink-700">₫{amount.toLocaleString('en-PH')} = ₱{vndToPeso(amount, fx.rate)} · </span> : null}
          ₫1 = ₱{fx.rate.toPrecision(5)}{fx.date ? ` · rate of ${fx.date}` : ''}
        </p>
      )}
      {fx.status === 'error' && (
        <p className="text-[11px] font-bold text-rose-600 mt-1">
          Could not get today's rate. Type the peso price below, or <button type="button" onClick={fx.retry} className="underline font-black">try again</button>.
        </p>
      )}
    </div>
  );
}

// Cost price, or base price plus the tax when Add tax is ticked. onChange(changes) gets the changed
// fields (cost_price, tax_on, cost_vnd). small: the tighter look of the Import New Batch form;
// ring: the focus colour of the form it sits in; vnd: also offer the price in Vietnamese dong.
function CostPriceField({ item, onChange, small = false, placeholder, ring = 'focus:ring-pink-500', vnd = false }) {
  const label = small ? 'block text-[10px] font-bold text-stone-600 uppercase mb-1' : 'block text-xs font-bold text-stone-600 uppercase mb-1';
  const input = `w-full border border-stone-300 rounded-lg ${small ? 'p-2' : 'p-2.5'} text-sm font-bold focus:ring-2 ${ring} focus:outline-none bg-[#f9f6f0]`;
  const cost = item.tax_on ? taxedCost(item.cost_price) : null;
  return (
    <div>
      {vnd && <VndPriceInput item={item} onChange={onChange} label={label} input={input} />}
      <label className={label}>{item.tax_on ? 'Base Price (₱)' : 'Cost Price (₱)'}</label>
      {/* Typing pesos directly replaces any dong amount. */}
      <input type="number" step="0.01" min="0" required placeholder={placeholder} aria-label={item.tax_on ? 'Base price' : 'Cost price'} value={item.cost_price} onChange={(e) => onChange({ cost_price: e.target.value, ...(vnd ? { cost_vnd: '' } : {}) })} className={input} />
      <label className="flex items-center gap-1.5 mt-2 w-fit text-[11px] font-bold text-stone-600 cursor-pointer select-none">
        <input type="checkbox" checked={!!item.tax_on} onChange={(e) => onChange({ tax_on: e.target.checked })} className="w-4 h-4 accent-pink-600" />
        Add {COST_TAX_PERCENT}% tax
      </label>
      {cost != null && (
        <p className="text-[11px] font-bold text-pink-700 mt-1.5">₱{parseFloat(item.cost_price).toFixed(2)} + {COST_TAX_PERCENT}% tax = ₱{cost.toFixed(2)} cost</p>
      )}
    </div>
  );
}

// The admin's note on a sale, under the sale in Sales History.
const SaleNote = ({ note }) => note ? (
  <span className="block max-w-xs mt-1 text-[11px] font-semibold italic text-stone-500 whitespace-pre-line break-words">Note: {note}</span>
) : null;

// Where a sale was made: the boutique, or one of the given pop-up events.
const PopupSelect = ({ value, onChange, popups }) => (
  <select aria-label="Sold at" value={value || ''} onChange={(e) => onChange(e.target.value)} className="w-full border border-stone-300 rounded-lg px-3 py-2 text-sm font-bold text-stone-800 bg-[#f9f6f0] focus:outline-none focus:ring-2 focus:ring-pink-500">
    <option value="">Boutique</option>
    {popups.map(p => <option key={p.id} value={String(p.id)}>{p.name} · {popupDates(p)}</option>)}
  </select>
);

// Pop-up event dates and times as customers read them: 'Sat, Nov 15, 2026' or 'Nov 15 – Nov 16, 2026', '10:00 AM – 6:00 PM'.
const popupDay = (value, options) => new Date(`${value}T00:00:00`).toLocaleDateString('en-PH', options);
const popupDates = (event) => {
  if (!event?.date) return '';
  if (!event.end_date || event.end_date === event.date) return popupDay(event.date, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  return `${popupDay(event.date, { month: 'short', day: 'numeric' })} – ${popupDay(event.end_date, { month: 'short', day: 'numeric', year: 'numeric' })}`;
};
const popupTime = (value) => {
  if (!value) return '';
  const [hours, minutes] = String(value).split(':').map(Number);
  return `${hours % 12 || 12}:${String(minutes).padStart(2, '0')} ${hours < 12 ? 'AM' : 'PM'}`;
};
const popupTimes = (event) => [popupTime(event?.start_time), popupTime(event?.end_time)].filter(Boolean).join(' – ');
const popupLastDay = (event) => event?.end_date || event?.date || '';
const popupIsOn = (event, day) => event?.date <= day && popupLastDay(event) >= day;

// A style's description: three lines on the card, and Read more for the rest.
function StyleDescription({ text, className = '' }) {
  const [open, setOpen] = useState(false);
  const value = String(text || '').trim();
  if (!value) return null;
  const long = value.length > 110 || value.split('\n').length > 3;
  return (
    <div className={className}>
      <p className={`text-xs text-stone-600 font-medium leading-relaxed whitespace-pre-line break-words ${open ? '' : 'line-clamp-3'}`}>{value}</p>
      {long && (
        <button type="button" onClick={(e) => { e.stopPropagation(); setOpen(o => !o); }} className="text-[11px] font-black text-pink-600 hover:text-pink-700 mt-0.5">
          {open ? 'Show less' : 'Read more'}
        </button>
      )}
    </div>
  );
}

// The next pop-up, in a slim bar under the customer navbar. Tapping it opens every upcoming pop-up;
// the ✕ closes the bar until the site is opened again.
function PopUpBar({ events, onOpen, onClose }) {
  if (!events.length) return null;
  const next = events[0];
  const happening = popupIsOn(next, getLocalDate());
  return (
    <div className="bg-pink-600 text-white flex items-stretch">
      <button type="button" onClick={onOpen} className="flex-1 min-w-0 pl-12 pr-2 sm:px-12 py-2.5 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-center text-xs sm:text-sm font-bold hover:bg-pink-700 transition">
        <span className="bg-white/20 text-[10px] font-black uppercase tracking-widest px-2 py-0.5 rounded-full">{happening ? 'Happening now' : 'Next pop-up'}</span>
        <span className="font-black">{next.name}</span>
        <span className="text-pink-100">· {popupDates(next)}</span>
        <span className="text-pink-100 hidden md:inline">· {next.venue}</span>
        <span className="font-black underline underline-offset-4 decoration-2">Details →</span>
      </button>
      <button type="button" onClick={onClose} aria-label="Close pop-up announcement" title="Close" className="w-10 sm:w-12 shrink-0 flex items-center justify-center text-pink-100 hover:text-white hover:bg-pink-700 font-black text-base transition">✕</button>
    </div>
  );
}

const mapsUrl = (venue) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(venue)}`;

// Every upcoming pop-up, soonest first: a sheet from the bottom on phones, a window on wider screens.
function PopUpDetails({ events, onClose }) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const today = getLocalDate();
  return (
    <div className="fixed inset-0 z-50 bg-stone-900/60 backdrop-blur-sm flex items-end sm:items-center justify-center sm:p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-labelledby="popups-title" onClick={(e) => e.stopPropagation()} className="bg-[#f9f6f0] w-full sm:max-w-lg max-h-[85vh] overflow-y-auto rounded-t-3xl sm:rounded-3xl shadow-2xl p-5 sm:p-6">
        <div className="flex items-start justify-between gap-3 mb-4">
          <div>
            <h2 id="popups-title" className="text-xl font-black text-stone-900">Catch Us at a Pop-up</h2>
            <p className="text-sm text-stone-500">Come see and try the collection in person.</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="w-9 h-9 rounded-full bg-white hover:bg-stone-100 border border-stone-200 text-stone-600 font-black shrink-0 transition">✕</button>
        </div>
        <div className="space-y-3">
          {events.map(event => {
            const sameMonth = event.end_date && event.end_date !== event.date && event.end_date.slice(0, 7) === event.date.slice(0, 7);
            return (
              <div key={event.id} className="bg-white rounded-2xl border border-stone-200 shadow-sm p-4 flex gap-4 min-w-0">
                <div className="w-16 shrink-0 rounded-xl bg-pink-50 border border-pink-100 text-pink-700 flex flex-col items-center justify-center py-2 h-fit">
                  <span className="text-[10px] font-black uppercase tracking-widest">{popupDay(event.date, { month: 'short' })}</span>
                  <span className="text-lg font-black leading-tight">{Number(event.date.slice(8))}{sameMonth ? `–${Number(event.end_date.slice(8))}` : ''}</span>
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="font-black text-stone-900 break-words">{event.name}</h3>
                    {popupIsOn(event, today) && <span className="bg-pink-600 text-white text-[10px] font-black uppercase tracking-widest px-2 py-0.5 rounded-full">Happening now</span>}
                  </div>
                  <span className="block text-sm font-bold text-pink-600">{popupDates(event)}</span>
                  {popupTimes(event) && <span className="block text-xs font-bold text-stone-500">{popupTimes(event)}</span>}
                  <span className="block text-sm font-bold text-stone-700 break-words mt-1">{event.venue}</span>
                  {event.notes && <p className="text-xs text-stone-500 whitespace-pre-line break-words mt-1">{event.notes}</p>}
                  <a href={mapsUrl(event.venue)} target="_blank" rel="noopener noreferrer" className="inline-block mt-2 text-xs font-black text-pink-600 hover:text-pink-700">Get directions →</a>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// Promo code, amount, and peso/percent switch for a pre-order or online order discount.
const PromoFields = ({ value, onChange }) => (
  <div className="flex gap-2">
    <input type="text" placeholder="Code (optional)" value={value.promo_code} onChange={(e) => onChange({ promo_code: e.target.value.toUpperCase() })} className="flex-1 min-w-0 border border-stone-300 rounded-lg px-3 py-2 text-sm font-bold uppercase bg-[#f9f6f0] focus:outline-none focus:ring-2 focus:ring-pink-500" />
    <input type="number" min="0" step="0.01" placeholder="0" value={value.discount_value} onChange={(e) => onChange({ discount_value: e.target.value })} className="w-20 border border-stone-300 rounded-lg px-2 py-2 text-sm font-black text-right bg-[#f9f6f0] focus:outline-none focus:ring-2 focus:ring-pink-500" />
    <div className="flex bg-[#f2ece4] p-1 rounded-lg shrink-0">
      {[['amount', '₱'], ['percent', '%']].map(([type, label]) => (
        <button key={type} type="button" onClick={() => onChange({ discount_type: type })} className={`w-8 rounded-md text-sm font-black transition ${value.discount_type === type ? 'bg-white text-pink-600 shadow-sm' : 'text-stone-500 hover:text-stone-800'}`}>{label}</button>
      ))}
    </div>
  </div>
);

// A legacy pre-order (created before multi-item support) only has flat item_name/size/color/quantity.
// Newer ones carry an `items` array — this normalizes either shape to an array for display/logic.
const preOrderItemList = (order) => {
  const items = parseSafeArray(order?.items);
  if (items.length > 0) return items;
  if (order?.item_name) {
    return [{ item_name: order.item_name, size: order.size, color: order.color, quantity: order.quantity || 1 }];
  }
  return [];
};

// For a pre-order item with no recorded batch: the oldest batch of that style and colour,
// which is the batch a reservation takes stock from first.
const preOrderOriginGarment = (garmentsList, item) => {
  const norm = (v) => String(v || '').trim().toLowerCase();
  return (garmentsList || [])
    .filter(g => norm(g?.name) === norm(item?.item_name) && normColorKey(g?.color) === normColorKey(item?.color))
    .sort((a, b) => a.id - b.id)[0] || null;
};

// ==========================================
// ERROR BOUNDARY (PREVENTS WHITE SCREENS)
// ==========================================
class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }
  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }
  componentDidCatch(error, errorInfo) {
    console.error("Critical Render Error Caught:", error, errorInfo);
  }
  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-rose-50 flex flex-col items-center justify-center p-6 text-center font-sans">
          <span className="text-6xl mb-4">💥</span>
          <h2 className="text-2xl font-black text-stone-900 mb-2">Display Error Caught</h2>
          <p className="text-stone-600 max-w-md mb-6 text-sm font-bold bg-white p-4 rounded-xl border border-stone-200 break-all overflow-hidden">
            {this.state.error?.message || "An unexpected rendering error occurred."}
          </p>
          <button onClick={() => window.location.reload()} className="bg-stone-900 hover:bg-black text-white font-black px-6 py-3 rounded-xl shadow transition">
            Reload Application
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

// Fleurette's social pages, shown in the customer page footer.
const SOCIAL_LINKS = [
  {
    name: 'Facebook',
    href: 'https://www.facebook.com/profile.php?id=61588796373437',
    icon: (
      <svg viewBox="0 0 24 24" fill="currentColor" className="w-5 h-5" aria-hidden="true">
        <path d="M9.101 23.691v-7.98H6.627v-3.667h2.474v-1.58c0-4.085 1.848-5.978 5.858-5.978.401 0 .955.042 1.468.103a8.68 8.68 0 0 1 1.141.195v3.325a8.623 8.623 0 0 0-.653-.036 26.805 26.805 0 0 0-.733-.009c-.707 0-1.259.096-1.675.309a1.686 1.686 0 0 0-.679.622c-.258.42-.374.995-.374 1.752v1.297h3.919l-.386 2.103-.287 1.564h-3.246v8.245C19.396 23.238 24 18.179 24 12.044c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.628 3.874 10.35 9.101 11.647Z" />
      </svg>
    ),
  },
  {
    name: 'Instagram',
    href: 'https://www.instagram.com/fleurettecdo/',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className="w-5 h-5" aria-hidden="true">
        <rect x="2.5" y="2.5" width="19" height="19" rx="5.5" />
        <circle cx="12" cy="12" r="4.3" />
        <circle cx="17.6" cy="6.4" r="0.9" fill="currentColor" stroke="none" />
      </svg>
    ),
  },
  {
    name: 'TikTok',
    href: 'https://www.tiktok.com/@fleurette.ph',
    icon: (
      <svg viewBox="0 0 24 24" fill="currentColor" className="w-5 h-5" aria-hidden="true">
        <path d="M12.525.02c1.31-.02 2.61-.01 3.91-.02.08 1.53.63 3.09 1.75 4.17 1.12 1.11 2.7 1.62 4.24 1.79v4.03c-1.44-.05-2.89-.35-4.2-.97-.57-.26-1.1-.59-1.62-.93-.01 2.92.01 5.84-.02 8.75-.08 1.4-.54 2.79-1.35 3.94-1.31 1.92-3.58 3.17-5.91 3.21-1.43.08-2.86-.31-4.08-1.03-2.02-1.19-3.44-3.37-3.65-5.71-.02-.5-.03-1-.01-1.49.18-1.9 1.12-3.72 2.58-4.96 1.66-1.44 3.98-2.13 6.15-1.72.02 1.48-.04 2.96-.04 4.44-.99-.32-2.15-.23-3.02.37-.63.41-1.11 1.04-1.36 1.75-.21.51-.15 1.07-.14 1.61.24 1.64 1.82 3.02 3.5 2.87 1.12-.01 2.19-.66 2.77-1.61.19-.33.4-.67.41-1.06.1-1.79.06-3.57.07-5.36.01-4.03-.01-8.05.02-12.07z" />
      </svg>
    ),
  },
];

function CustomerView() {
  const [garments, setGarments] = useState([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeCategory, setActiveCategory] = useState('All');
  const [activeSize, setActiveSize] = useState('All');
  const [activeAvailability, setActiveAvailability] = useState('All');
  const [cart, setCart] = useState([]);
  const [showOrder, setShowOrder] = useState(false);
  const [catalogVersion, setCatalogVersion] = useState(0); // bump to reload stock after an order
  const [loading, setLoading] = useState(true);
  const [zoomedImage, setZoomedImage] = useState(null);
  const [detail, setDetail] = useState(null); // { design, idx }: the card opened for its details
  const [popups, setPopups] = useState([]);
  const [showPopups, setShowPopups] = useState(false);
  // Closed only for this visit: the bar is back whenever the site is opened again.
  const [popupBarClosed, setPopupBarClosed] = useState(false);
  // The header slides away while scrolling down and comes back when scrolling up.
  const [headerHidden, setHeaderHidden] = useState(false);
  useEffect(() => {
    let lastY = window.scrollY;
    const onScroll = () => {
      const y = window.scrollY;
      if (Math.abs(y - lastY) < 8) return;
      setHeaderHidden(y > lastY && y > 80);
      lastY = y;
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  const scrollTo = (id) => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });

  useEffect(() => {
    axios.get(`${API_BASE}upcoming-popups/`)
      .then(res => setPopups(Array.isArray(res.data) ? res.data : (res.data?.results || [])))
      .catch(() => { /* no pop-ups shown */ });
  }, []);

  useEffect(() => {
    const fetchGarments = async () => {
      try {
        // Public catalogue: no login needed, and no cost or profit figures.
        const res = await axios.get(`${API_BASE}catalog/`);
        const gData = Array.isArray(res.data) ? res.data : (res.data?.results || []);
        setGarments((gData || []).map(g => ({ ...g, sizes: parseSafeArray(g?.sizes), image: formatImageUrl(g?.image), photos: formatPhotos(g?.photos) })));
      } catch (error) {
        console.error("Error fetching garments:", error);
      } finally {
        setLoading(false);
      }
    };
    fetchGarments();
  }, [catalogVersion]);

  // buyNow: go straight to the checkout form.
  const addToCart = (item, size, quantity, left, buyNow = false) => {
    const key = orderLineKey(item, size);
    setCart(prev => prev.some(l => l.key === key)
      ? prev.map(l => l.key === key ? { ...l, quantity: l.quantity + quantity } : l)
      : [...prev, {
          key, name: item.name, color: item.color, category: item.category, size, quantity,
          unit_price: parseFloat(item.selling_price) || 0, image: item.image || null, max: left,
        }]);
    if (buyNow) { setDetail(null); setShowOrder(true); }
  };
  const cartPieces = cart.reduce((sum, l) => sum + l.quantity, 0);

  const mergedGarmentsList = mergeGarments(garments);
  const categories = ['All', ...new Set((mergedGarmentsList || []).map(g => String(g?.category || 'Uncategorized')))];

  const filteredGarments = (mergedGarmentsList || [])
    .filter(item => {
      if (!item) return false;
      const searchLower = String(searchQuery || '').toLowerCase();
      const matchesSearch = String(item.name || '').toLowerCase().includes(searchLower) || 
                            String(item.batch_name || '').toLowerCase().includes(searchLower) ||
                            String(item.description || '').toLowerCase().includes(searchLower);
      const matchesCategory = activeCategory === 'All' || (item.category || 'Uncategorized') === activeCategory;
      // Size and availability look at the same stock: e.g. size M must itself be in a pre-order batch for "Pre-Order".
      // Sold Out is the opposite: nothing left in any batch, or nothing left in the chosen size.
      // Hide Sold Out keeps whatever can still be ordered, on hand or on pre-order.
      const anyBatch = activeAvailability === 'All' || activeAvailability === 'Available';
      const matchesStock = activeAvailability === 'Sold Out'
        ? !parseSafeArray(item.sizes).some(sz => (activeSize === 'All' || sz?.size === activeSize) && sz?.quantity > 0)
        : (activeSize === 'All' && activeAvailability === 'All') || (item.underlying_garments || []).some(g =>
          (anyBatch || (activeAvailability === 'Pre-order') === (g?.batch_status === 'Pre-order')) &&
          parseSafeArray(g?.sizes).some(sz => (activeSize === 'All' || sz?.size === activeSize) && sz?.quantity > 0));
      return matchesSearch && matchesCategory && matchesStock;
    })
    .sort((a, b) => String(a?.name || '').localeCompare(String(b?.name || '')));

  return (
    <div className="min-h-screen bg-[#f9f6f0] font-sans text-stone-800 relative">
      <header className={`sticky top-0 z-30 shadow-sm transition-transform duration-300 ${headerHidden ? '-translate-y-full' : ''}`}>
        <nav className="bg-white/90 backdrop-blur-md border-b border-stone-200" aria-label="Main">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 flex justify-between items-center h-16">
            <button type="button" onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })} className="flex items-center gap-2" aria-label="Fleurette, back to top">
              <span className="text-2xl">🌸</span>
              <span className="font-black text-xl tracking-tight text-stone-900">FLEURETTE</span>
            </button>
            <div className="flex items-center gap-1 sm:gap-2">
              <button type="button" onClick={() => scrollTo('shop')} className="hidden sm:inline-block px-3 py-2 rounded-lg text-sm font-black text-stone-700 hover:text-pink-600 transition">Shop</button>
              {popups.length > 0 && (
                <button type="button" onClick={() => setShowPopups(true)} className="relative px-3 py-2 rounded-lg text-sm font-black text-stone-700 hover:text-pink-600 transition">
                  Pop-ups
                  <span className="absolute top-1.5 right-1 w-2 h-2 rounded-full bg-pink-600" aria-hidden="true" />
                </button>
              )}
              <button type="button" onClick={() => scrollTo('contact')} className="hidden sm:inline-block px-3 py-2 rounded-lg text-sm font-black text-stone-700 hover:text-pink-600 transition">Contact</button>
              <Link to="/login" className="ml-1 text-[11px] sm:text-xs font-black text-white hover:text-white bg-pink-600 hover:bg-pink-700 transition uppercase tracking-wider px-3 sm:px-4 py-2 sm:py-2.5 rounded-xl shadow-md whitespace-nowrap">
                Admin Login
              </Link>
            </div>
          </div>
        </nav>
        {!popupBarClosed && <PopUpBar events={popups} onOpen={() => setShowPopups(true)} onClose={() => setPopupBarClosed(true)} />}
      </header>

      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-10">
        <div id="shop" className="text-center max-w-2xl mx-auto mb-8 scroll-mt-32">
          <h2 className="text-4xl font-black text-stone-900 mb-4">Latest Collection</h2>
          <p className="text-stone-500">Discover our newest arrivals. Browse available sizes and colors below.</p>
          <div className="mt-6 flex items-center gap-2 max-w-lg mx-auto">
            <div className="relative flex-1 min-w-0">
              <span className="absolute inset-y-0 left-0 pl-4 flex items-center pointer-events-none text-stone-400">🔍</span>
              <input
                type="text" placeholder="Search styles..."
                value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full pl-11 pr-4 py-3 bg-white border border-stone-300 rounded-2xl text-sm font-bold shadow-sm focus:outline-none focus:ring-2 focus:ring-pink-500"
              />
            </div>
            <FiltersButton
              buttonClassName="px-4 py-3 rounded-2xl text-sm"
              groups={[
                { label: 'Category', value: activeCategory, onChange: setActiveCategory, options: categories.map(cat => [cat, String(cat)]) },
                { label: 'Size', value: activeSize, onChange: setActiveSize, options: SIZE_FILTER_OPTIONS },
                { label: 'Availability', value: activeAvailability, onChange: setActiveAvailability, options: [['All', 'All'], ['Available', 'Hide Sold Out'], ['On-hand', 'In Stock'], ['Pre-order', 'Pre-Order'], ['Sold Out', 'Sold Out']] },
              ]}
              onClear={() => { setActiveCategory('All'); setActiveSize('All'); setActiveAvailability('All'); }}
            />
          </div>
        </div>

        {loading ? (
          <div className="text-center text-stone-500 font-bold py-20">Loading Fleurette Collection...</div>
        ) : filteredGarments.length === 0 ? (
          <div className="text-center py-20">
            <p className="text-stone-500 font-bold mb-3">No styles match your search and filters.</p>
            <button type="button" onClick={() => { setSearchQuery(''); setActiveCategory('All'); setActiveSize('All'); setActiveAvailability('All'); }} className="text-sm font-black text-pink-600 hover:text-pink-700">Clear search and filters</button>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
            {groupGarmentDesigns(filteredGarments).map(design => (
              <CustomerDesignCard key={`cust-${design.key}`} design={design} onOpen={(idx) => setDetail({ design, idx })} />
            ))}
          </div>
        )}
      </main>

      <footer id="contact" className="bg-white border-t border-stone-200 mt-6 scroll-mt-32">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-10 flex flex-col items-center text-center gap-4">
          {/* The word is centred on its own; the flower hangs off its left edge so it doesn't push the word right. */}
          <div className="relative">
            <span className="absolute right-full top-1/2 -translate-y-1/2 mr-2 text-2xl">🌸</span>
            <span className="font-black text-xl tracking-tight text-stone-900">FLEURETTE</span>
          </div>
          <p className="text-sm text-stone-500 max-w-md">
            <span className="block font-black text-stone-800">Found something you love? Message us to order! 💌</span>
            Follow us so you never miss a restock, pop-up, or promo.
          </p>
          <div className="flex items-center gap-3">
            {SOCIAL_LINKS.map(link => (
              <a
                key={link.name}
                href={link.href}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`Fleurette on ${link.name}`}
                title={link.name}
                className="w-11 h-11 rounded-full bg-pink-600 hover:bg-pink-700 text-white flex items-center justify-center shadow-md transition hover:-translate-y-0.5"
              >
                {link.icon}
              </a>
            ))}
          </div>
          <span className="text-xs font-bold text-stone-400">© {new Date().getFullYear()} Fleurette. All rights reserved.</span>
        </div>
      </footer>

      {cartPieces > 0 && !showOrder && (
        <button type="button" onClick={() => setShowOrder(true)} className="fixed bottom-6 right-6 z-40 bg-pink-600 hover:bg-pink-700 text-white font-black px-5 py-3.5 rounded-2xl shadow-2xl shadow-pink-600/40 flex items-center gap-2 transition active:scale-95">
          Cart
          <span className="bg-white text-pink-600 text-xs font-black rounded-full min-w-6 h-6 px-1.5 flex items-center justify-center">{cartPieces}</span>
        </button>
      )}
      {showOrder && <OrderCheckoutModal cart={cart} setCart={setCart} onClose={() => setShowOrder(false)} onPlaced={() => setCatalogVersion(v => v + 1)} />}

      {detail && (
        <CustomerItemDetails
          key={`${detail.design.key}-${detail.idx}`} design={detail.design} startIdx={detail.idx} paused={!!zoomedImage}
          onClose={() => setDetail(null)} onZoom={setZoomedImage} cart={cart} onAdd={addToCart}
        />
      )}
      {zoomedImage && (
        <PhotoViewer photos={zoomedImage.photos} startIndex={zoomedImage.index} onClose={() => setZoomedImage(null)} />
      )}
      {showPopups && <PopUpDetails events={popups} onClose={() => setShowPopups(false)} />}
    </div>
  );
}

// Where customers are sent to send their order. The ref carries the order code for the Messenger bot.
const MESSENGER_URL = 'https://m.me/61588796373437';
const messengerOrderUrl = (order) => `${MESSENGER_URL}?ref=${encodeURIComponent(order.code)}&text=${encodeURIComponent(order.summary)}`;

const copyText = async (text) => {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
};

const orderLineKey = (item, size) => `${normNameKey(item.name)}|${normColorKey(item.color)}|${normNameKey(item.category)}|${size}`;

// The customer's checkout: cart items, name and contact, then sending the order to the shop's Messenger.
function OrderCheckoutModal({ cart, setCart, onClose, onPlaced }) {
  const [name, setName] = useState('');
  const [contact, setContact] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [placed, setPlaced] = useState(null);
  const [copied, setCopied] = useState(false);
  const total = cart.reduce((sum, l) => sum + l.unit_price * l.quantity, 0);
  const changeQty = (key, q) => setCart(prev => prev.map(l => l.key === key ? { ...l, quantity: Math.max(1, Math.min(l.max, q)) } : l));
  const remove = (key) => setCart(prev => prev.filter(l => l.key !== key));

  const submit = async (e) => {
    e.preventDefault();
    if (sending || cart.length === 0) return;
    setSending(true);
    setError('');
    try {
      const { data } = await axios.post(`${API_BASE}online-orders/place/`, {
        customer_name: name.trim(), contact_number: contact.trim(),
        items: cart.map(l => ({ name: l.name, color: l.color, category: l.category, size: l.size, quantity: l.quantity })),
      });
      setPlaced(data);
      setCart([]);
      onPlaced();
      // Go to Messenger straight away when the order is safely copied; otherwise the button below copies and opens it.
      const ok = await copyText(data.summary);
      setCopied(ok);
      if (ok) setTimeout(() => { window.location.href = messengerOrderUrl(data); }, 1500);
    } catch (err) {
      const d = err.response?.data;
      if (Array.isArray(d?.shortages)) {
        setError(`Sorry, not enough stock: ${d.shortages.map(sh => `${sh.item}${normColorKey(sh.color) ? ` (${sh.color})` : ''} size ${displaySize(sh.size)}, ${sh.available} left`).join('; ')}.`);
        onPlaced();
      } else if (err.response?.status === 429) {
        setError('Too many orders from this device. Please wait a while or message us directly.');
      } else {
        setError(d?.error || 'Could not send your order. Please check your connection and try again.');
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-stone-900/60 backdrop-blur-sm flex items-center justify-center p-4 z-50" onClick={placed ? undefined : onClose}>
      <div className="bg-white rounded-3xl shadow-2xl w-full max-w-md max-h-[90vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
        {placed ? (
          <div className="p-6 overflow-y-auto">
            <h2 className="text-xl font-black text-stone-900 mb-1">Your items are on hold!</h2>
            <p className="text-sm text-stone-500 mb-4">Order <strong className="text-stone-900">{placed.code}</strong>. We'll keep them for 24 hours. Send us your order on Messenger, then wait for our reply.</p>
            <pre className="whitespace-pre-wrap text-xs font-bold text-stone-700 bg-[#f9f6f0] border border-stone-200 rounded-xl p-3 mb-3 font-sans">{placed.summary}</pre>
            <p className="text-xs font-bold text-pink-700 mb-4">{copied ? 'Your order is copied. If it isn\'t already in the chat, just paste and send. Opening Messenger...' : 'Tap the button to copy your order and open Messenger, then paste and send.'}</p>
            <button type="button" onClick={async () => { setCopied(await copyText(placed.summary)); window.location.href = messengerOrderUrl(placed); }} className="w-full bg-pink-600 hover:bg-pink-700 text-white font-black py-3 rounded-xl shadow-lg transition active:scale-95 mb-2">
              Copy Order &amp; Open Messenger
            </button>
            <button type="button" onClick={onClose} className="w-full py-2 text-sm font-bold text-stone-500 hover:text-stone-800">Back to shop</button>
          </div>
        ) : (
          <form onSubmit={submit} className="flex flex-col min-h-0">
            <div className="flex justify-between items-center p-6 pb-4 border-b border-stone-100">
              <h2 className="text-xl font-black text-stone-900">Checkout</h2>
              <button type="button" onClick={onClose} className="text-stone-400 hover:text-stone-600 font-bold text-xl" aria-label="Close">&times;</button>
            </div>
            <div className="p-6 pt-4 overflow-y-auto flex-1 space-y-4">
              {cart.length === 0 ? (
                <p className="text-center text-stone-400 font-bold py-6">Your cart is empty.</p>
              ) : (
                <div className="space-y-2">
                  {cart.map(l => (
                    <div key={l.key} className="flex items-center gap-3 bg-[#f9f6f0] border border-stone-200 rounded-xl p-2.5">
                      <div className="w-12 h-12 rounded-lg bg-[#f2ece4] overflow-hidden shrink-0 flex items-center justify-center">
                        {l.image ? <img src={l.image} alt={l.name} className="w-full h-full object-cover" /> : <span className="text-xl">👗</span>}
                      </div>
                      <div className="flex-1 min-w-0">
                        <span className="block font-black text-sm text-stone-900 truncate">{l.name}</span>
                        <span className="block text-[11px] font-bold text-stone-500">{normColorKey(l.color) ? `${l.color} · ` : ''}Size {displaySize(l.size)} · ₱{l.unit_price.toFixed(2)}</span>
                      </div>
                      <div className="flex items-center border border-stone-300 rounded-lg bg-white shrink-0">
                        <button type="button" onClick={() => changeQty(l.key, l.quantity - 1)} className="w-7 h-8 font-black text-stone-600">-</button>
                        <span className="w-6 text-center font-black text-sm">{l.quantity}</span>
                        <button type="button" onClick={() => changeQty(l.key, l.quantity + 1)} disabled={l.quantity >= l.max} className="w-7 h-8 font-black text-stone-600 disabled:text-stone-300">+</button>
                      </div>
                      <button type="button" onClick={() => remove(l.key)} className="text-rose-500 hover:text-rose-700 font-black text-lg px-1" aria-label={`Remove ${l.name}`}>&times;</button>
                    </div>
                  ))}
                </div>
              )}
              <div className="flex justify-between items-center font-black text-stone-900"><span>Total</span><span>₱{total.toFixed(2)}</span></div>
              <input type="text" required autoFocus maxLength={255} placeholder="Your name" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} className="w-full border border-stone-300 rounded-xl p-3 text-sm font-bold bg-[#f9f6f0] focus:outline-none focus:ring-2 focus:ring-pink-500" />
              <input type="tel" required placeholder="Contact number" autoComplete="tel" pattern="[0-9+()\-\s]{7,20}" title="Numbers only, for example 0917 123 4567" value={contact} onChange={(e) => setContact(e.target.value)} className="w-full border border-stone-300 rounded-xl p-3 text-sm font-bold bg-[#f9f6f0] focus:outline-none focus:ring-2 focus:ring-pink-500" />
              <p className="text-[11px] font-bold text-stone-500">We'll hold your items for 24 hours. You'll be sent to our Messenger to send your order, then we'll reply to confirm.</p>
              {error && <p className="text-xs font-bold text-rose-600">{error}</p>}
            </div>
            <div className="p-6 pt-4 border-t border-stone-100">
              <button type="submit" disabled={sending || cart.length === 0} className="w-full bg-pink-600 hover:bg-pink-700 disabled:opacity-50 text-white font-black py-3 rounded-xl shadow-lg transition active:scale-95">
                {sending ? 'Sending...' : 'Send via Messenger'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

// One customer card per design; the colour buttons switch the photo, price and sizes shown.
// Stock per size of one colour, split into batches that have arrived (on hand) and batches still on pre-order.
const variantSizeStock = (item) => {
  const sizeStock = { S: { onHand: 0, preOrder: 0 }, M: { onHand: 0, preOrder: 0 }, L: { onHand: 0, preOrder: 0 }, XL: { onHand: 0, preOrder: 0 } };
  (item?.underlying_garments || []).forEach(g => {
    const bucket = g?.batch_status === 'Pre-order' ? 'preOrder' : 'onHand';
    parseSafeArray(g?.sizes).forEach(sz => {
      if (!sizeStock[sz?.size]) sizeStock[sz?.size] = { onHand: 0, preOrder: 0 };
      sizeStock[sz.size][bucket] += parseInt(sz?.quantity) || 0;
    });
  });
  return sizeStock;
};

const variantColorLabel = (v) => (!v?.color || v.color === 'N/A' ? 'No color' : String(v.color));

// What a customer sees after tapping a card: the photos, price, description and stock per size of each
// colour. Tapping a size shows the quantity and the order buttons. Tapping the photo opens it full size.
// onAdd(item, size, quantity, left, buyNow) puts the pieces in the cart.
function CustomerItemDetails({ design, startIdx = 0, onClose, cart, onAdd, onZoom, paused = false }) {
  const [selectedIdx, setSelectedIdx] = useState(startIdx);
  const [photoIdx, setPhotoIdx] = useState(0);
  const [size, setSize] = useState('');
  const [quantity, setQuantity] = useState(1);
  const [added, setAdded] = useState('');
  useEffect(() => {
    if (paused) return undefined; // the full-size photo is open and handles Escape itself
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, paused]);
  const item = design.variants[selectedIdx] || design.variants[0];
  const ownPhotos = variantPhotoUrls(item);
  const photos = ownPhotos.length > 0 ? ownPhotos : [design.variants.find(v => v?.image)?.image].filter(Boolean);
  const shown = Math.min(photoIdx, Math.max(photos.length - 1, 0));
  const sizeStock = variantSizeStock(item);
  const soldOut = !(item?.total_pieces > 0);
  const description = String(design.description || '').trim();
  const pickColor = (i) => { setSelectedIdx(i); setPhotoIdx(0); setSize(''); setQuantity(1); };
  // Pieces of a size still free to order: its stock less what is already in the cart.
  const inCart = (sz) => (cart || []).filter(l => l.key === orderLineKey(item, sz)).reduce((sum, l) => sum + l.quantity, 0);
  const leftOf = (sz) => { const st = sizeStock[sz] || { onHand: 0, preOrder: 0 }; return st.onHand + st.preOrder - inCart(sz); };
  const left = size ? leftOf(size) : 0;
  const pickSize = (sz) => { setSize(sz); setQuantity(1); setAdded(''); };
  const order = (buyNow) => {
    onAdd(item, size, quantity, left, buyNow);
    if (!buyNow) {
      setAdded(`Added ${quantity} × ${displaySize(size)} to your cart.`);
      setSize('');
      setQuantity(1);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-stone-900/60 backdrop-blur-sm flex items-end sm:items-center justify-center sm:p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label={design.name} onClick={(e) => e.stopPropagation()} className="bg-white w-full sm:max-w-4xl max-h-[92vh] overflow-y-auto rounded-t-3xl sm:rounded-3xl shadow-2xl flex flex-col md:flex-row relative">
        <button type="button" onClick={onClose} aria-label="Close details" className="absolute top-3 right-3 z-10 w-10 h-10 rounded-full bg-white/90 hover:bg-white border border-stone-200 text-stone-700 font-black shadow-sm transition">✕</button>

        <div className="md:w-1/2 bg-[#f2ece4] p-4 sm:p-6 flex flex-col items-center gap-3 shrink-0">
          <div className="relative w-full aspect-[1.1] rounded-2xl overflow-hidden bg-[#eae4dc]">
            {photos.length > 0 ? (
              <button type="button" onClick={() => onZoom({ photos, index: shown })} aria-label="View photo full size" className="w-full h-full cursor-zoom-in">
                <img src={photos[shown]} alt={design.name} className={`w-full h-full object-cover ${soldOut ? 'opacity-50 grayscale' : ''}`} />
              </button>
            ) : (
              <div className="w-full h-full flex items-center justify-center text-7xl text-stone-300">👗</div>
            )}
            {soldOut && <span className="absolute top-3 left-3 bg-stone-900 text-white text-[10px] font-black uppercase tracking-widest px-3 py-1.5 rounded-full shadow-lg pointer-events-none">Sold Out</span>}
            {photos.length > 1 && (
              <>
                <button type="button" onClick={() => setPhotoIdx((shown - 1 + photos.length) % photos.length)} aria-label="Previous photo" className="absolute left-2 top-1/2 -translate-y-1/2 w-9 h-9 rounded-full bg-white/85 hover:bg-white text-stone-900 font-black text-lg shadow">‹</button>
                <button type="button" onClick={() => setPhotoIdx((shown + 1) % photos.length)} aria-label="Next photo" className="absolute right-2 top-1/2 -translate-y-1/2 w-9 h-9 rounded-full bg-white/85 hover:bg-white text-stone-900 font-black text-lg shadow">›</button>
              </>
            )}
          </div>
          {photos.length > 1 && (
            <div className="flex gap-2 overflow-x-auto max-w-full p-1">
              {photos.map((url, i) => (
                <button key={`dthumb-${i}`} type="button" onClick={() => setPhotoIdx(i)} aria-label={`Photo ${i + 1}`} className={`w-14 h-14 rounded-lg overflow-hidden shrink-0 border-2 transition ${i === shown ? 'border-pink-600' : 'border-transparent opacity-70 hover:opacity-100'}`}>
                  <img src={url} alt="" className="w-full h-full object-cover" />
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="md:w-1/2 p-5 sm:p-7 flex flex-col gap-4 min-w-0">
          <div className="pr-10">
            <span className="text-xs font-bold text-stone-400">{String(design.category || 'Uncategorized')}</span>
            <h2 className="text-2xl sm:text-3xl font-black text-stone-900 leading-tight break-words">{String(design.name || 'Unnamed')}</h2>
            <span className="block text-2xl font-black text-pink-600 mt-1">₱{parseFloat(item?.selling_price || 0).toFixed(2)}</span>
          </div>

          {design.variants.length > 1 ? (
            <div>
              <span className="text-[10px] font-bold text-stone-400 uppercase tracking-wider mb-2 block">Colors</span>
              <div className="flex flex-wrap gap-2">
                {design.variants.map((v, i) => (
                  <button key={`dcolor-${v?.id}-${i}`} type="button" onClick={() => pickColor(i)} className={`text-[11px] font-black uppercase tracking-wider px-3 py-1.5 rounded-full border transition ${i === selectedIdx ? 'bg-pink-600 text-white border-pink-600' : 'bg-white text-stone-600 border-stone-300 hover:bg-stone-100'} ${v?.total_pieces === 0 ? 'line-through opacity-60' : ''}`}>
                    {variantColorLabel(v)}
                  </button>
                ))}
              </div>
            </div>
          ) : normColorKey(item?.color) && (
            <span className="w-fit bg-stone-100 text-stone-600 border border-stone-200 text-[10px] font-black uppercase tracking-widest px-2.5 py-1 rounded-md">{String(item.color)}</span>
          )}

          {description && (
            <div>
              <span className="text-[10px] font-bold text-stone-400 uppercase tracking-wider mb-1 block">Description</span>
              <p className="text-sm text-stone-700 leading-relaxed whitespace-pre-line break-words">{description}</p>
            </div>
          )}

          <div>
            <span className="text-[10px] font-bold text-stone-400 uppercase tracking-wider mb-2 block">{soldOut ? 'Stock per Size' : 'Stock per Size · tap one to order'}</span>
            <div className="grid grid-cols-2 gap-2">
              {['S', 'M', 'L', 'XL'].map(sz => {
                const st = sizeStock[sz] || { onHand: 0, preOrder: 0 };
                const free = leftOf(sz);
                const status = st.onHand > 0 ? `${st.onHand} in stock`
                  : st.preOrder > 0 ? `${st.preOrder} on pre-order`
                  : 'Sold out';
                const picked = size === sz;
                const cls = picked ? 'bg-pink-600 border-pink-600 text-white'
                  : free <= 0 ? 'bg-stone-50 border-stone-200 text-stone-400 cursor-not-allowed'
                  : st.onHand > 0 ? 'bg-[#f9f6f0] border-stone-300 text-stone-800 hover:border-pink-500'
                  : 'bg-pink-50 border-pink-300 text-pink-700 hover:border-pink-500';
                return (
                  <button key={`dsize-${sz}`} type="button" data-size={sz} disabled={free <= 0} aria-pressed={picked} onClick={() => pickSize(sz)}
                    className={`flex items-center justify-between gap-2 border-2 rounded-xl px-3 py-2 text-left transition ${cls}`}>
                    <span className="font-black text-sm">{displaySize(sz)}</span>
                    <span className={`text-xs font-bold text-right ${st.onHand === 0 && st.preOrder === 0 ? 'line-through' : ''}`}>
                      {status}{st.onHand > 0 && st.preOrder > 0 ? ` · ${st.preOrder} on pre-order` : ''}
                      {st.onHand + st.preOrder > 0 && free <= 0 ? ' · all in your cart' : ''}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {soldOut ? (
            <p className="mt-auto pt-2 text-sm font-bold text-stone-500">This color is sold out{design.variants.some(v => v?.total_pieces > 0) ? '. Pick another color above.' : '.'}</p>
          ) : size ? (
            <div className="mt-auto pt-2 space-y-3" data-order-panel>
              <div className="flex items-center justify-between gap-3">
                <div>
                  <span className="text-[10px] font-bold text-stone-400 uppercase tracking-wider block">Quantity · Size {displaySize(size)}</span>
                  {(sizeStock[size]?.onHand || 0) === 0 && <span className="text-[11px] font-bold text-pink-700">This size is on pre-order.</span>}
                </div>
                <div className="flex items-center border border-stone-300 rounded-xl bg-[#f9f6f0] shrink-0">
                  <button type="button" onClick={() => setQuantity(q => Math.max(1, q - 1))} disabled={quantity <= 1} aria-label="Fewer" className="w-10 h-10 font-black text-stone-600 disabled:text-stone-300">-</button>
                  <span className="w-8 text-center font-black" aria-label="Quantity">{quantity}</span>
                  <button type="button" onClick={() => setQuantity(q => Math.min(left, q + 1))} disabled={quantity >= left} aria-label="More" className="w-10 h-10 font-black text-stone-600 disabled:text-stone-300">+</button>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button type="button" onClick={() => order(false)} className="bg-white hover:bg-pink-50 text-pink-600 border-2 border-pink-600 font-black py-3 rounded-xl text-sm transition active:scale-95">Add to Cart</button>
                <button type="button" onClick={() => order(true)} className="bg-pink-600 hover:bg-pink-700 text-white border-2 border-pink-600 font-black py-3 rounded-xl text-sm shadow-sm transition active:scale-95">Buy Now</button>
              </div>
            </div>
          ) : (
            <p className={`mt-auto pt-2 text-sm font-bold ${added ? 'text-emerald-700' : 'text-stone-500'}`}>{added ? `✓ ${added} Tap a size to add more.` : 'Tap a size to choose it.'}</p>
          )}
        </div>
      </div>
    </div>
  );
}

function CustomerDesignCard({ design, onOpen }) {
  // Start on the first colour that still has stock.
  const [selectedIdx, setSelectedIdx] = useState(() => Math.max(0, design.variants.findIndex(v => v?.total_pieces > 0)));
  const [photoIdx, setPhotoIdx] = useState(0);
  const item = design.variants[selectedIdx] || design.variants[0];
  const hasMultipleColors = design.variants.length > 1;
  // Photos of the selected colour; a colour with none borrows the first photo of another colour.
  const ownPhotos = variantPhotoUrls(item);
  const photos = ownPhotos.length > 0 ? ownPhotos : [design.variants.find(v => v?.image)?.image].filter(Boolean);
  const image = photos[Math.min(photoIdx, photos.length - 1)] || null;
  const stepPhoto = (e, step) => { e.stopPropagation(); setPhotoIdx(i => (i + step + photos.length) % photos.length); };
  const colorLabel = variantColorLabel;
  const sizeStock = variantSizeStock(item);
  const onHandTotal = Object.values(sizeStock).reduce((sum, v) => sum + v.onHand, 0);
  const preOrderTotal = Object.values(sizeStock).reduce((sum, v) => sum + v.preOrder, 0);
  const preOrderOnly = onHandTotal === 0 && preOrderTotal > 0;

  return (
    <div onClick={() => onOpen(selectedIdx)} className="bg-white rounded-3xl shadow-sm border border-stone-200/80 overflow-hidden flex flex-col group relative cursor-pointer hover:shadow-xl transition duration-300">
      {item?.total_pieces === 0 && (
        <div className="absolute top-4 right-4 bg-stone-900 text-white text-[10px] font-black uppercase tracking-widest px-3 py-1.5 rounded-full z-10 shadow-lg">Sold Out</div>
      )}
      {preOrderOnly && (
        <div className="absolute top-4 right-4 bg-pink-600 text-white text-[10px] font-black uppercase tracking-widest px-3 py-1.5 rounded-full z-10 shadow-lg">Pre-Order</div>
      )}
      <div className="relative h-72 bg-[#f2ece4] overflow-hidden flex items-center justify-center p-4">
        {image ? (
          <>
            <img key={image} src={image} alt={design.name} onError={(e) => { e.target.style.display = 'none'; e.target.nextSibling.style.display = 'block'; }} className={`w-full h-full object-cover rounded-xl transition duration-500 ${item?.total_pieces === 0 ? 'opacity-50 grayscale' : 'group-hover:scale-105'}`} />
            <span className="text-6xl text-stone-300 hidden">👗</span>
          </>
        ) : (
          <span className="text-6xl text-stone-300">👗</span>
        )}
        {photos.length > 1 && (
          <>
            {/* Small arrows at the frame's edges: faint on phones, shown on hover on computers. */}
            <button type="button" onClick={(e) => stepPhoto(e, -1)} aria-label="Previous photo" className="absolute left-0.5 top-1/2 -translate-y-1/2 w-7 h-7 rounded-full bg-white/75 hover:bg-white text-stone-800 font-black text-sm leading-none shadow-sm z-10 transition opacity-70 sm:opacity-0 sm:group-hover:opacity-100">‹</button>
            <button type="button" onClick={(e) => stepPhoto(e, 1)} aria-label="Next photo" className="absolute right-0.5 top-1/2 -translate-y-1/2 w-7 h-7 rounded-full bg-white/75 hover:bg-white text-stone-800 font-black text-sm leading-none shadow-sm z-10 transition opacity-70 sm:opacity-0 sm:group-hover:opacity-100">›</button>
            <div className="absolute bottom-6 left-1/2 -translate-x-1/2 flex gap-1.5 z-10">
              {photos.map((_, i) => (
                <span key={`dot-${i}`} className={`h-1.5 rounded-full transition-all ${i === Math.min(photoIdx, photos.length - 1) ? 'w-4 bg-pink-600' : 'w-1.5 bg-white/90'}`} />
              ))}
            </div>
          </>
        )}
      </div>
      <div className="p-5 flex flex-col flex-1">
        <div className="flex justify-between items-start mb-1">
          <h3 className="font-black text-lg text-stone-900 leading-tight pr-2">{String(design.name || 'Unnamed')}</h3>
          {!hasMultipleColors && item?.color && item.color !== 'N/A' && (<span className="bg-stone-100 text-stone-600 border border-stone-200 text-[9px] font-black uppercase tracking-widest px-2 py-1 rounded-md shrink-0">{String(item.color)}</span>)}
        </div>
        <span className="text-xs font-bold text-stone-400 mb-2 block">{String(design.category || 'Uncategorized')}</span>
        <StyleDescription text={design.description} className="mb-3" />
        <span className="text-2xl font-black text-pink-600 mb-4">₱{parseFloat(item?.selling_price || 0).toFixed(2)}</span>

        {hasMultipleColors && (
          <div className="mb-4" onClick={(e) => e.stopPropagation()}>
            <span className="text-[10px] font-bold text-stone-400 uppercase tracking-wider mb-2 block">Colors</span>
            <div className="flex flex-wrap gap-2">
              {design.variants.map((v, i) => (
                <button
                  key={`cust-color-${v?.id}-${i}`}
                  type="button"
                  onClick={() => { setSelectedIdx(i); setPhotoIdx(0); }}
                  className={`text-[11px] font-black uppercase tracking-wider px-3 py-1.5 rounded-full border transition ${
                    i === selectedIdx ? 'bg-pink-600 text-white border-pink-600' : 'bg-white text-stone-600 border-stone-300 hover:bg-stone-100'
                  } ${v?.total_pieces === 0 ? 'line-through opacity-60' : ''}`}
                >
                  {colorLabel(v)}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="mt-auto">
          <span className="text-[10px] font-bold text-stone-400 uppercase tracking-wider mb-2 block">Available Sizes</span>
          <div className="flex flex-wrap gap-2">
            {parseSafeArray(item?.sizes).map(s => {
              const stock = sizeStock[s?.size] || { onHand: 0, preOrder: 0 };
              // On hand wins; a size only available from a pre-order batch is shown as pre-order.
              const cls = stock.onHand > 0 ? 'bg-[#f9f6f0] border-stone-300 text-stone-700'
                : stock.preOrder > 0 ? 'bg-pink-50 border-pink-300 text-pink-700'
                : 'bg-stone-50 border-stone-100 text-stone-300 line-through';
              return (
                <span key={`sz-${s?.size}`} className={`text-xs font-black px-3 py-1.5 rounded-lg border ${cls}`} title={stock.onHand === 0 && stock.preOrder > 0 ? 'Available on pre-order' : undefined}>
                  {displaySize(s?.size || 'N/A')}
                </span>
              );
            })}
          </div>
          {preOrderTotal > 0 && onHandTotal > 0 && Object.values(sizeStock).some(v => v.onHand === 0 && v.preOrder > 0) && (
            <span className="block text-[10px] font-bold text-pink-700 mt-2">Pink sizes are available on pre-order</span>
          )}
          {item?.total_pieces > 0 && (
            <div className="grid grid-cols-2 gap-2 mt-4">
              <button type="button" onClick={(e) => { e.stopPropagation(); onOpen(selectedIdx); }} className="bg-white hover:bg-pink-50 text-pink-600 border-2 border-pink-600 font-black py-2 px-1 rounded-xl text-xs transition active:scale-95">
                Add to Cart
              </button>
              <button type="button" onClick={(e) => { e.stopPropagation(); onOpen(selectedIdx); }} className="bg-pink-600 hover:bg-pink-700 text-white border-2 border-pink-600 font-black py-2 px-1 rounded-xl text-xs shadow-sm transition active:scale-95">
                Buy Now
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function LoginScreen() {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [signingIn, setSigningIn] = useState(false);
  const navigate = useNavigate();

  // The backend checks the username and password and returns login tokens.
  const handleLogin = async (e) => {
    e.preventDefault();
    setError('');
    setSigningIn(true);
    try {
      const { data } = await axios.post(`${API_BASE}auth/token/`, { username: username.trim(), password });
      writeStore(AUTH_ACCESS_KEY, data.access);
      writeStore(AUTH_REFRESH_KEY, data.refresh);
      navigate('/admin');
    } catch (err) {
      const status = err.response?.status;
      setError(status === 401 ? 'Incorrect username or password.'
        : status === 429 ? 'Too many attempts. Please wait a minute and try again.'
        : 'Could not reach the server. It may be waking up, so try again in a moment.');
    } finally {
      setSigningIn(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#eae4dc] flex items-center justify-center p-4 font-sans">
      <div className="bg-white p-8 rounded-3xl shadow-2xl w-full max-w-sm border border-stone-200 text-center">
        <div className="text-4xl mb-4">🌸</div>
        <h2 className="text-2xl font-black text-stone-900 mb-1">Boutique Admin</h2>
        <p className="text-stone-500 text-sm mb-6">Sign in to access the POS system</p>
        
        <form onSubmit={handleLogin} className="space-y-4">
          <input type="text" placeholder="Username" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required className="w-full border border-stone-300 rounded-xl p-3 text-center font-bold focus:ring-2 focus:ring-pink-500 focus:outline-none bg-[#f9f6f0]"/>
          <div className="relative">
            <input type={showPassword ? "text" : "password"} placeholder="Password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required className="w-full border border-stone-300 rounded-xl p-3 pr-12 text-center font-bold focus:ring-2 focus:ring-pink-500 focus:outline-none bg-[#f9f6f0]"/>
            <button type="button" onClick={() => setShowPassword(!showPassword)} className="absolute inset-y-0 right-0 pr-3.5 flex items-center text-stone-400 hover:text-stone-700 text-base select-none transition" title={showPassword ? "Hide password" : "Show password"}>{showPassword ? '👁️' : '👁️‍🗨️'}</button>
          </div>
          {error && <p className="text-rose-500 text-xs font-bold">{error}</p>}
          <button type="submit" disabled={signingIn} className="w-full bg-stone-900 hover:bg-black disabled:opacity-60 text-white font-black py-3 rounded-xl shadow-lg transition active:scale-95">{signingIn ? 'Signing in…' : 'Login to Workspace'}</button>
        </form>
        <div className="mt-6 pt-6 border-t border-stone-100">
          <Link to="/" className="text-xs font-bold text-stone-400 hover:text-stone-600 transition">← Back to Customer Catalog</Link>
        </div>
      </div>
    </div>
  );
}

// 6c. PHOTO CROPPER. The full photo is shown with a fixed-ratio crop box (same ratio as the product
// card's image area). Drag the box to move it, or drag a corner to resize it. The card preview shows
// the result. Applying the crop outputs a cropped JPEG File that is uploaded instead of the original.
const CROP_ASPECT = 1.1; // matches the product card's image area (width : height)
const CROP_OUT_WIDTH = 1100;
const CROP_MAX_W = 340; // editor size on screen (px)
const CROP_MAX_H = 260;
const CROP_MIN_W = 30; // smallest crop width, in photo pixels
const CROP_MIN_SCREEN = 48; // and on screen, so the box and its corners stay easy to grab

const clampNum = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Crops a photo to the product card's shape: drag the box, resize it from a corner, then Apply crop.
function CropEditor({ src, previewName, previewPrice, onApply, onCancel, accent = 'pink', title = '', cancelLabel = 'Cancel' }) {
  const [natural, setNatural] = useState({ w: 0, h: 0 });
  const [crop, setCrop] = useState(null); // { x, y, w } in photo pixels; crop height = w / CROP_ASPECT
  const [roomW, setRoomW] = useState(CROP_MAX_W);
  const containerRef = useRef(null);
  const editorRef = useRef(null);
  const imgRef = useRef(null);
  const dragRef = useRef(null);
  const btnClass = accent === 'amber' ? 'bg-amber-500 hover:bg-amber-600' : 'bg-pink-600 hover:bg-pink-700';

  // Width the editor can use: the space it sits in, less room for the corner handles.
  useEffect(() => {
    const el = editorRef.current;
    if (!el) return undefined;
    const measure = () => setRoomW(Math.max(120, Math.min(CROP_MAX_W, el.clientWidth - 40)));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [src]);

  const scale = natural.w ? Math.min(roomW / natural.w, CROP_MAX_H / natural.h) : 0; // screen px per photo px
  const cropH = crop ? crop.w / CROP_ASPECT : 0;

  const onPhotoLoad = (e) => {
    const nw = e.currentTarget.naturalWidth;
    const nh = e.currentTarget.naturalHeight;
    setNatural({ w: nw, h: nh });
    // Start with the largest crop box of the card's ratio, centred on the photo.
    const w = Math.min(nw, nh * CROP_ASPECT);
    setCrop({ w, x: (nw - w) / 2, y: (nh - w / CROP_ASPECT) / 2 });
    requestAnimationFrame(() => editorRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }));
  };

  const beginDrag = (e, mode) => {
    e.stopPropagation();
    e.preventDefault();
    containerRef.current.setPointerCapture(e.pointerId);
    dragRef.current = { mode, sx: e.clientX, sy: e.clientY, crop0: crop };
  };

  const onPointerMove = (e) => {
    const d = dragRef.current;
    if (!d || !scale) return;
    const dx = (e.clientX - d.sx) / scale;
    const dy = (e.clientY - d.sy) / scale;
    const c = d.crop0;
    const h0 = c.w / CROP_ASPECT;

    if (d.mode === 'move') {
      setCrop({
        w: c.w,
        x: clampNum(c.x + dx, 0, natural.w - c.w),
        y: clampNum(c.y + dy, 0, natural.h - h0),
      });
      return;
    }

    // Corner resize: the opposite corner stays fixed as the anchor.
    const left = d.mode.includes('w');
    const top = d.mode.includes('n');
    const ax = left ? c.x + c.w : c.x;
    const ay = top ? c.y + h0 : c.y;
    const wFromX = left ? c.w - dx : c.w + dx;
    const wFromY = (top ? h0 - dy : h0 + dy) * CROP_ASPECT;
    const w0 = Math.abs(wFromX - c.w) >= Math.abs(wFromY - c.w) ? wFromX : wFromY;
    // Largest width that keeps the box inside the photo from the anchor corner.
    const maxW = Math.min(left ? ax : natural.w - ax, (top ? ay : natural.h - ay) * CROP_ASPECT);
    const minW = Math.max(CROP_MIN_W, CROP_MIN_SCREEN / scale);
    const w = clampNum(w0, Math.min(minW, maxW), maxW);
    const h = w / CROP_ASPECT;
    setCrop({ w, x: left ? ax - w : ax, y: top ? ay - h : ay });
  };

  const endDrag = () => { dragRef.current = null; };

  const applyCrop = () => {
    const img = imgRef.current;
    if (!img || !crop) return;
    const outW = CROP_OUT_WIDTH;
    const outH = Math.round(outW / CROP_ASPECT);
    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    canvas.getContext('2d').drawImage(img, crop.x, crop.y, crop.w, cropH, 0, 0, outW, outH);
    canvas.toBlob((blob) => {
      if (!blob) return;
      onApply(new File([blob], 'photo.jpg', { type: 'image/jpeg' }));
    }, 'image/jpeg', 0.92);
  };

  // Card preview: the photo positioned so only the crop box shows, at any size.
  const previewStyle = crop ? {
    width: `${(natural.w / crop.w) * 100}%`,
    height: `${(natural.h / cropH) * 100}%`,
    left: `${(-crop.x / crop.w) * 100}%`,
    top: `${(-crop.y / cropH) * 100}%`,
  } : { opacity: 0 };

  const corners = [
    { id: 'nw', pos: '-top-2.5 -left-2.5', cursor: 'cursor-nwse-resize' },
    { id: 'ne', pos: '-top-2.5 -right-2.5', cursor: 'cursor-nesw-resize' },
    { id: 'sw', pos: '-bottom-2.5 -left-2.5', cursor: 'cursor-nesw-resize' },
    { id: 'se', pos: '-bottom-2.5 -right-2.5', cursor: 'cursor-nwse-resize' },
  ];
  // The crop box on screen, and the dimmed photo around it.
  const frame = crop ? { left: crop.x * scale, top: crop.y * scale, width: crop.w * scale, height: cropH * scale } : null;

  return (
    <div ref={editorRef} className="bg-white p-3 rounded-xl border border-stone-200 space-y-3 scroll-mt-3 md:scroll-mt-48">
      {title && <p className="text-xs font-black text-stone-800">{title}</p>}
      {/* The buttons sit at the top, so they stay on screen above the form's bottom bar. */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="basis-full sm:basis-0 sm:flex-1 text-[11px] font-bold text-stone-500">Drag the box to move it, drag a corner to resize. The area outside is cropped away.</p>
        <div className="flex gap-1.5 shrink-0 ml-auto">
          <button type="button" onClick={onCancel} className="px-3 py-2 rounded-lg text-xs font-bold text-stone-600 hover:bg-stone-100">{cancelLabel}</button>
          <button type="button" onClick={applyCrop} disabled={!crop} className={`${btnClass} text-white font-extrabold px-4 py-2 rounded-lg text-xs shadow transition disabled:opacity-50`}>Apply crop</button>
        </div>
      </div>

      <div
        ref={containerRef}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        className="relative mx-auto my-3 select-none touch-none"
        style={{ width: natural.w ? natural.w * scale : roomW, height: natural.h ? natural.h * scale : 200 }}
      >
        <div className="absolute inset-0 overflow-hidden bg-stone-900 rounded-lg">
          <img
            ref={imgRef} src={src} alt="" draggable={false} onLoad={onPhotoLoad}
            className="absolute inset-0 w-full h-full pointer-events-none"
          />
          {frame && (
            <div className="absolute pointer-events-none" style={{ ...frame, boxShadow: '0 0 0 9999px rgba(0,0,0,0.55)' }} />
          )}
        </div>
        {frame && (
          <div
            onPointerDown={(e) => beginDrag(e, 'move')}
            data-crop-box
            className="absolute border-2 border-white cursor-move"
            style={frame}
          >
            {corners.map((c) => (
              <span
                key={c.id}
                data-corner={c.id}
                onPointerDown={(e) => beginDrag(e, c.id)}
                className={`absolute w-5 h-5 bg-white border-2 border-stone-700 rounded-full shadow ${c.pos} ${c.cursor} after:content-[''] after:absolute after:-inset-2.5`}
              />
            ))}
          </div>
        )}
      </div>

      <div className="flex justify-center">
        <div className="flex flex-col items-center gap-1">
          <span className="text-[10px] font-black uppercase tracking-wider text-stone-500">Card preview</span>
          <div className="w-24 bg-white rounded-2xl shadow-md border border-stone-200 overflow-hidden">
            <div className="relative bg-[#f2ece4] overflow-hidden" style={{ aspectRatio: `${CROP_ASPECT}` }}>
              <img src={src} alt="" draggable={false} className="absolute max-w-none pointer-events-none" style={previewStyle} />
            </div>
            <div className="p-1.5">
              <p className="font-black text-[10px] text-stone-900 truncate">{previewName || 'Style name'}</p>
              <p className="font-black text-pink-600 text-[10px]">₱{parseFloat(previewPrice || 0).toFixed(2)}</p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// The main photo: pick one, crop it, and it becomes the style's photo (onChange gets the cropped File).
function PhotoCropper({ file, currentUrl, previewName, previewPrice, onChange, accent = 'pink' }) {
  const [rawFile, setRawFile] = useState(null);
  const [resultUrl, setResultUrl] = useState(null);

  useEffect(() => {
    if (!file) { setResultUrl(null); return undefined; }
    const url = URL.createObjectURL(file);
    setResultUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  const pickFile = (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (f) setRawFile(f);
  };

  const shownUrl = resultUrl || currentUrl;

  if (!rawFile) {
    return (
      <div className="flex items-center gap-3">
        {shownUrl ? (
          <img src={shownUrl} alt="Photo" className="w-16 h-16 object-cover rounded-lg border border-stone-200 shrink-0" />
        ) : (
          <div className="w-16 h-16 rounded-lg bg-[#f2ece4] border border-stone-200 flex items-center justify-center text-2xl shrink-0">👗</div>
        )}
        <div className="flex-1 min-w-0 space-y-1">
          <input
            type="file" accept="image/*" onChange={pickFile}
            className="w-full text-xs text-stone-500 file:mr-2 file:py-1 file:px-3 file:rounded-md file:border-0 file:text-[10px] file:font-bold file:bg-pink-50 file:text-pink-700 hover:file:bg-pink-100 border border-stone-200 rounded-lg p-1 bg-[#f9f6f0]"
          />
          {file && (
            <button type="button" onClick={() => onChange(null)} className="text-[10px] font-black text-rose-600 hover:text-rose-800">Discard new photo</button>
          )}
        </div>
      </div>
    );
  }

  return (
    <FileCropEditor
      file={rawFile} previewName={previewName} previewPrice={previewPrice} accent={accent}
      onApply={(cropped) => { onChange(cropped); setRawFile(null); }}
      onCancel={() => setRawFile(null)}
    />
  );
}

// Most extra photos an item can have (the server allows the same).
const MAX_EXTRA_PHOTOS = 6;

// A small square of a picked photo, with a button to take it out.
function PickedPhotoThumb({ file, onRemove }) {
  const [src, setSrc] = useState(null);
  useEffect(() => {
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return (
    <div className="relative aspect-square rounded-lg overflow-hidden border border-stone-200 bg-[#f2ece4]">
      {src && <img src={src} alt="Extra" className="w-full h-full object-cover" />}
      <button type="button" onClick={onRemove} className="absolute top-1 right-1 w-6 h-6 rounded-full bg-white/90 hover:bg-white text-rose-600 font-black text-sm leading-none shadow" title="Remove photo">&times;</button>
    </div>
  );
}

// Extra photos for an item that is not saved yet: each picked photo is cropped first, and the
// cropped photos are kept in files until the item is saved. room: how many more it can have.
function ExtraPhotosPicker({ files, onChange, room, previewName, previewPrice }) {
  const [queue, setQueue] = useState({ files: [], total: 0 });
  const left = room - files.length;
  const pick = (list) => {
    const picked = Array.from(list || []).filter(f => f.type.startsWith('image/'));
    if (picked.length === 0) return;
    if (picked.length > left) { alert(`An item can have up to ${MAX_EXTRA_PHOTOS} extra photos. You can add ${Math.max(left, 0)} more.`); return; }
    setQueue({ files: picked, total: picked.length });
  };
  const next = () => setQueue(prev => ({ ...prev, files: prev.files.slice(1) }));
  return (
    <div>
      <div className="flex justify-between items-center mb-1">
        <label className="block text-[10px] font-bold text-stone-600 uppercase">More Photos (Optional)</label>
        <span className="text-[10px] font-bold text-stone-400">{MAX_EXTRA_PHOTOS - room + files.length} / {MAX_EXTRA_PHOTOS}</span>
      </div>
      <div className="grid grid-cols-4 sm:grid-cols-6 gap-2">
        {files.map((f, i) => (
          <PickedPhotoThumb key={`${f.name}-${f.lastModified}-${i}`} file={f} onRemove={() => onChange(files.filter((_, j) => j !== i))} />
        ))}
        {left > 0 && queue.files.length === 0 && (
          <label className="aspect-square rounded-lg border-2 border-dashed border-stone-300 flex flex-col items-center justify-center text-stone-500 text-[10px] font-black transition cursor-pointer hover:border-pink-500 hover:text-pink-600">
            <span className="text-lg leading-none">＋</span>
            Add photos
            <input type="file" accept="image/*" multiple className="hidden" onChange={(e) => { pick(e.target.files); e.target.value = ''; }} />
          </label>
        )}
      </div>
      {queue.files.length > 0 && (
        <div className="mt-2">
          <FileCropEditor
            file={queue.files[0]} previewName={previewName} previewPrice={previewPrice}
            title={queue.total > 1 ? `Photo ${queue.total - queue.files.length + 1} of ${queue.total}` : ''}
            cancelLabel="Skip" onApply={(cropped) => { onChange([...files, cropped]); next(); }} onCancel={next}
          />
        </div>
      )}
    </div>
  );
}

// The crop editor for a picked file (it makes and frees the file's address for the photo).
function FileCropEditor({ file, ...props }) {
  const [src, setSrc] = useState(null);
  useEffect(() => {
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return src ? <CropEditor key={src} src={src} {...props} /> : null;
}

// 6b. GROUP COLOR VARIANTS INTO ONE DESIGN CARD (name + category). Input is the per-color
// merged list from mergeGarments; each design keeps its color variants under `variants`.
const groupGarmentDesigns = (mergedList) => {
  const designMap = {};
  (mergedList || []).forEach(v => {
    const key = `${String(v?.name || '').trim().toLowerCase()}-${String(v?.category || '').trim().toLowerCase()}`;
    if (!designMap[key]) {
      designMap[key] = { key, name: v?.name, category: v?.category, description: '', variants: [] };
    }
    designMap[key].variants.push(v);
    if (!designMap[key].description && v?.description) designMap[key].description = v.description;
  });
  return Object.values(designMap);
};

// One design card. Lets the admin pick a color variant on the card itself; clicking the card
// opens the sell/restock modal for whichever color is currently selected.
function DesignCard({ design, onOpen, showProfit = true }) {
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [photoIdx, setPhotoIdx] = useState(0);
  const variant = design.variants[selectedIdx] || design.variants[0];
  const hasMultipleColors = design.variants.length > 1;
  // Photos of the selected colour (main + extras from every batch); a colour with none borrows another's photo.
  const ownPhotos = variantPhotoUrls(variant);
  const photos = ownPhotos.length > 0 ? ownPhotos : [design.variants.find(v => v?.image)?.image].filter(Boolean);
  const shownIdx = Math.min(photoIdx, Math.max(photos.length - 1, 0));
  const image = photos[shownIdx] || null;
  const stepPhoto = (e, step) => { e.stopPropagation(); setPhotoIdx(i => (i + step + photos.length) % photos.length); };
  const colorLabel = (v) => (!v?.color || v.color === 'N/A' ? 'No color' : String(v.color));

  return (
    <div onClick={() => onOpen(variant)} className="bg-white rounded-3xl shadow-sm hover:shadow-xl border border-stone-200/80 transition duration-300 overflow-hidden flex flex-col group cursor-pointer relative">
      {variant?.total_pieces === 0 && (
        <div className="absolute top-4 right-4 bg-stone-900 text-white text-[10px] font-black uppercase tracking-widest px-3 py-1.5 rounded-full z-10 shadow-lg">Sold Out</div>
      )}
      <div className="relative h-64 bg-[#f2ece4] overflow-hidden shrink-0 flex items-center justify-center pt-2">
        {image ? (<img key={image} src={image} alt={design.name} className={`w-full h-full object-cover transition duration-500 ${variant?.total_pieces === 0 ? 'opacity-50 grayscale' : 'group-hover:scale-105'}`} />) : (<span className="text-6xl text-stone-300 select-none">👗</span>)}
        {photos.length > 1 && (
          <>
            <button type="button" onClick={(e) => stepPhoto(e, -1)} aria-label="Previous photo" className="absolute left-1.5 top-1/2 -translate-y-1/2 w-7 h-7 rounded-full bg-white/75 hover:bg-white text-stone-800 font-black text-sm leading-none shadow-sm z-10 transition opacity-70 sm:opacity-0 sm:group-hover:opacity-100">‹</button>
            <button type="button" onClick={(e) => stepPhoto(e, 1)} aria-label="Next photo" className="absolute right-1.5 top-1/2 -translate-y-1/2 w-7 h-7 rounded-full bg-white/75 hover:bg-white text-stone-800 font-black text-sm leading-none shadow-sm z-10 transition opacity-70 sm:opacity-0 sm:group-hover:opacity-100">›</button>
            <div className="absolute bottom-3 left-3 flex gap-1.5 z-10">
              {photos.map((_, i) => (
                <span key={`adot-${i}`} className={`h-1.5 rounded-full transition-all ${i === shownIdx ? 'w-4 bg-pink-600' : 'w-1.5 bg-white/90'}`} />
              ))}
            </div>
          </>
        )}
        <div className="absolute bottom-3 right-3 bg-[#eae4dc]/90 backdrop-blur-md text-stone-900 px-3 py-1 rounded-full text-xs font-black shadow-md">{variant?.total_pieces} pcs left</div>
      </div>
      <div className="p-5 flex flex-col justify-between flex-1">
        <div>
          <div className="flex justify-between items-start mb-1">
            <h3 className="font-black text-lg text-stone-900 leading-tight pr-2 group-hover:text-pink-600 transition">{String(design.name || 'Unnamed')}</h3>
            {!hasMultipleColors && variant?.color && variant.color !== 'N/A' && (
              <span className="bg-stone-100 text-stone-600 border border-stone-200 text-[9px] font-black uppercase tracking-widest px-2 py-1 rounded-md shrink-0">
                {String(variant.color)}
              </span>
            )}
          </div>
          <span className="text-xs font-bold text-stone-400 mb-2 block">{String(design.category || 'Uncategorized')}</span>
          <StyleDescription text={design.description} className="mb-2" />

          {hasMultipleColors && (
            <div className="flex flex-wrap gap-1.5 mb-2" onClick={(e) => e.stopPropagation()}>
              {design.variants.map((v, i) => (
                <button
                  key={`color-${v?.id}-${i}`}
                  type="button"
                  onClick={() => { setSelectedIdx(i); setPhotoIdx(0); }}
                  className={`text-[10px] font-black uppercase tracking-wider px-2.5 py-1 rounded-full border transition ${
                    i === selectedIdx ? 'bg-pink-600 text-white border-pink-600' : 'bg-white text-stone-600 border-stone-300 hover:bg-stone-100'
                  } ${v?.total_pieces === 0 ? 'line-through opacity-60' : ''}`}
                >
                  {colorLabel(v)}
                </button>
              ))}
            </div>
          )}

          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-black text-stone-900">₱{parseFloat(variant?.selling_price || 0).toFixed(2)}</span>
          </div>
          {showProfit && <span className="inline-block bg-pink-100 text-pink-800 text-[11px] font-black px-2.5 py-0.5 rounded-md mt-1.5">+₱{parseFloat(variant?.profit_per_piece || 0).toFixed(2)} profit / ea</span>}
        </div>
        <div className="mt-4 pt-3 border-t border-stone-100 grid grid-cols-4 gap-1">
          {parseSafeArray(variant?.sizes).map((s) => (
            <div key={`szi-${s?.size}`} className={`text-center py-1 rounded border text-[11px] font-black ${s?.quantity > 0 ? 'bg-[#f9f6f0] text-stone-700 border-stone-200' : 'bg-red-50 text-red-500 border-red-200 opacity-60'}`}>{displaySize(s?.size)}: {s?.quantity}</div>
          ))}
        </div>
      </div>
    </div>
  );
}

const ReportStat = ({ label, value, note }) => (
  <div className="bg-white rounded-3xl p-5 shadow-sm border border-stone-200 min-w-0">
    <span className="text-[10px] font-black text-stone-400 uppercase tracking-widest block mb-1">{label}</span>
    <span className="text-2xl font-black text-stone-900 break-words">{value}</span>
    {note && <span className="block text-[11px] font-bold text-stone-500 mt-1">{note}</span>}
  </div>
);

const ReportTable = ({ title, count, emptyText, headers, children }) => (
  <div className="bg-white rounded-3xl shadow-sm border border-stone-200 overflow-hidden mb-6">
    <div className="p-5 border-b border-stone-200 bg-[#f2ece4] flex justify-between items-center gap-3">
      <h3 className="font-black text-stone-900 text-base">{title}</h3>
      {count > 0 && <span className="text-xs font-bold text-stone-600 bg-white px-3 py-1 rounded-lg border border-stone-200 shrink-0">{count}</span>}
    </div>
    {count === 0 ? (
      <p className="p-6 text-center text-sm font-bold text-stone-400">{emptyText}</p>
    ) : (
      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="text-stone-500 text-[11px] uppercase tracking-wider font-extrabold border-b border-stone-200">
              {headers.map(([label, align]) => <th key={label} className={`p-4 whitespace-nowrap ${align || ''}`}>{label}</th>)}
            </tr>
          </thead>
          <tbody className="divide-y divide-stone-200/80 text-sm font-bold text-stone-700">{children}</tbody>
        </table>
      </div>
    )}
  </div>
);

const pesos = (value) => `₱${(value || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function SalesReport({ transactions }) {
  const today = getLocalDate();
  const [mode, setMode] = useState('daily');
  const [day, setDay] = useState(today);
  const [month, setMonth] = useState(today.slice(0, 7));
  const [range, setRange] = useState({ from: `${today.slice(0, 7)}-01`, to: today });
  const [exporting, setExporting] = useState(false);
  // Picking a From after To (or a To before From) moves the other date along with it.
  const setRangeDay = (field, value) => {
    if (!value) return;
    setRange(prev => {
      const next = { ...prev, [field]: value };
      if (next.from > next.to) next[field === 'from' ? 'to' : 'from'] = value;
      return next;
    });
  };

  const report = buildSalesReport(transactions, mode === 'daily' ? day : mode === 'monthly' ? month : range);
  const { totals } = report;
  const months = [...new Set([today.slice(0, 7), month, ...transactions.map(t => String(t.date || '').slice(0, 7)).filter(Boolean)])].sort().reverse();
  const monthName = (value) => new Date(`${value}-01T00:00:00`).toLocaleDateString('en-PH', { month: 'long', year: 'numeric' });

  const exportExcel = async () => {
    setExporting(true);
    try {
      await downloadSalesReportExcel(report);
    } catch (error) {
      alert(`Could not create the Excel file: ${error.message}`);
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="animate-fade-in max-w-6xl mx-auto">
      <div className="mb-6">
        <h2 className="text-2xl md:text-3xl font-black text-stone-900 tracking-tight">Sales Report</h2>
        <p className="text-stone-500 text-sm mt-1">Totals, best sellers and promo usage for a day, a month or a range of dates</p>
      </div>

      <div className="flex flex-wrap items-center gap-2 mb-6">
        <div className="flex bg-[#f2ece4] p-1 rounded-xl">
          {[['daily', 'Daily'], ['monthly', 'Monthly'], ['range', 'Range']].map(([value, label]) => (
            <button key={value} type="button" onClick={() => setMode(value)} className={`px-4 py-1.5 rounded-lg text-sm font-black transition ${mode === value ? 'bg-white text-pink-600 shadow-sm' : 'text-stone-500 hover:text-stone-800'}`}>{label}</button>
          ))}
        </div>
        {mode === 'daily' ? (
          <input type="date" aria-label="Report day" value={day} onChange={(e) => { if (e.target.value) setDay(e.target.value); }} className="border border-stone-300 rounded-xl px-3 py-2 text-sm font-bold text-stone-800 bg-white focus:outline-none focus:ring-2 focus:ring-pink-500" />
        ) : mode === 'range' ? (
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 text-xs font-extrabold text-stone-500 uppercase">From
              <input type="date" aria-label="Report from" value={range.from} onChange={(e) => setRangeDay('from', e.target.value)} className="border border-stone-300 rounded-xl px-3 py-2 text-sm font-bold text-stone-800 bg-white normal-case focus:outline-none focus:ring-2 focus:ring-pink-500" />
            </label>
            <label className="flex items-center gap-1.5 text-xs font-extrabold text-stone-500 uppercase">To
              <input type="date" aria-label="Report to" value={range.to} onChange={(e) => setRangeDay('to', e.target.value)} className="border border-stone-300 rounded-xl px-3 py-2 text-sm font-bold text-stone-800 bg-white normal-case focus:outline-none focus:ring-2 focus:ring-pink-500" />
            </label>
          </div>
        ) : (
          <select aria-label="Report month" value={month} onChange={(e) => setMonth(e.target.value)} className="border border-stone-300 rounded-xl px-3 py-2 text-sm font-bold text-stone-800 bg-white focus:outline-none focus:ring-2 focus:ring-pink-500">
            {months.map(m => <option key={m} value={m}>{monthName(m)}</option>)}
          </select>
        )}
        <div className="flex gap-2 sm:ml-auto">
          <button type="button" onClick={() => downloadSalesReportCsv(report)} disabled={totals.transactions === 0} className="bg-white hover:bg-stone-50 disabled:opacity-50 border border-stone-300 text-stone-700 font-extrabold px-4 py-2 rounded-xl text-sm transition">Export CSV</button>
          <button type="button" onClick={exportExcel} disabled={totals.transactions === 0 || exporting} className="bg-pink-600 hover:bg-pink-700 disabled:opacity-50 text-white font-extrabold px-4 py-2 rounded-xl shadow-md text-sm transition">{exporting ? 'Exporting…' : 'Export Excel'}</button>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-3">
        <ReportStat label="Revenue Collected" value={pesos(totals.collected)} note={`Sales ${pesos(totals.fromSales)} · Pre-orders ${pesos(totals.fromPreOrders)}`} />
        <ReportStat label="Pieces Sold" value={totals.pieces} note={`${totals.transactions} transaction${totals.transactions === 1 ? '' : 's'}`} />
        <ReportStat label="Discounts Given" value={pesos(totals.discount)} />
        <ReportStat label="Balance to Collect" value={pesos(totals.balance)} note="From these pre-orders" />
      </div>
      <p className="text-xs font-bold text-stone-400 mb-6">Pre-orders count the money paid so far, under the date the order was made.</p>

      {report.byDay && (
        <ReportTable title="By Day" count={report.days.length} emptyText="No sales in these dates." headers={[['Date'], ['Transactions', 'text-right'], ['Pieces', 'text-right'], ['Discounts', 'text-right'], ['Revenue', 'text-right']]}>
          {report.days.map(d => (
            <tr key={d.date}>
              <td className="p-4 whitespace-nowrap">{d.date}</td>
              <td className="p-4 text-right">{d.transactions}</td>
              <td className="p-4 text-right">{d.pieces}</td>
              <td className="p-4 text-right text-pink-700">{d.discount > 0 ? `-${pesos(d.discount)}` : '—'}</td>
              <td className="p-4 text-right font-black text-stone-900">{pesos(d.collected)}</td>
            </tr>
          ))}
        </ReportTable>
      )}

      {report.popups.length > 0 && (
        <ReportTable title="Pop-up Sales" count={report.popups.length} emptyText="" headers={[['Pop-up'], ['Transactions', 'text-right'], ['Pieces', 'text-right'], ['Revenue', 'text-right']]}>
          {report.popups.map(popup => (
            <tr key={popup.name}>
              <td className="p-4 text-stone-900">{popup.name}</td>
              <td className="p-4 text-right">{popup.transactions}</td>
              <td className="p-4 text-right">{popup.pieces}</td>
              <td className="p-4 text-right font-black text-stone-900">{pesos(popup.collected)}</td>
            </tr>
          ))}
        </ReportTable>
      )}

      <ReportTable title="By Mode of Payment" count={report.payments.length} emptyText="No payments in this period." headers={[['Mode of Payment'], ['Transactions', 'text-right'], ['Revenue', 'text-right']]}>
        {report.payments.map(payment => (
          <tr key={payment.method || 'none'}>
            <td className="p-4 text-stone-900">{payment.method || 'Not selected'}</td>
            <td className="p-4 text-right">{payment.transactions}</td>
            <td className="p-4 text-right font-black text-stone-900">{pesos(payment.collected)}</td>
          </tr>
        ))}
      </ReportTable>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
        <ReportTable title="Best Sellers" count={report.bestSellers.length} emptyText="Nothing sold in this period." headers={[['#'], ['Style'], ['Sales', 'text-right'], ['Pre-orders', 'text-right'], ['Pieces', 'text-right']]}>
          {report.bestSellers.slice(0, 10).map((seller, i) => (
            <tr key={`${seller.name}|${seller.color}`}>
              <td className="p-4 text-stone-400">{i + 1}</td>
              <td className="p-4 text-stone-900">{seller.name}{seller.color ? ` (${seller.color})` : ''}</td>
              <td className="p-4 text-right">{seller.salePieces}</td>
              <td className="p-4 text-right">{seller.preOrderPieces}</td>
              <td className="p-4 text-right font-black text-stone-900">{seller.pieces}</td>
            </tr>
          ))}
        </ReportTable>

        <ReportTable title="Promo Usage" count={report.promos.length} emptyText="No discounts in this period." headers={[['Code'], ['Used', 'text-right'], ['Discount', 'text-right'], ['Order Value', 'text-right']]}>
          {report.promos.map(promo => (
            <tr key={promo.code || 'no-code'}>
              <td className="p-4 text-stone-900">{promo.code || 'No code'}</td>
              <td className="p-4 text-right">{promo.uses}</td>
              <td className="p-4 text-right text-pink-700">-{pesos(promo.discount)}</td>
              <td className="p-4 text-right">{pesos(promo.orderValue)}</td>
            </tr>
          ))}
        </ReportTable>
      </div>

      {!report.isMonth && (
        <ReportTable title="Transactions" count={report.transactions.length} emptyText="No sales on this day." headers={[['Type'], ['Customer'], ['Items'], ['Payment'], ['Discount', 'text-right'], ['Balance', 'text-right'], ['Revenue', 'text-right']]}>
          {report.transactions.map(t => (
            <tr key={t.id}>
              <td className="p-4 whitespace-nowrap">{t.type}</td>
              <td className="p-4">{t.customer || '—'}</td>
              <td className="p-4 min-w-48 text-stone-900">{t.items.map(itemLabel).join(', ')}</td>
              <td className="p-4">{t.paymentMethod || '—'}</td>
              <td className="p-4 text-right text-pink-700">{t.discount > 0 ? `-${pesos(t.discount)}` : '—'}</td>
              <td className="p-4 text-right">{t.balance > 0 ? pesos(t.balance) : '—'}</td>
              <td className="p-4 text-right font-black text-stone-900">{pesos(t.collected)}</td>
            </tr>
          ))}
        </ReportTable>
      )}
    </div>
  );
}

// Pop-up events: add, change and remove them, and see what each one sold.
// sales: Sales History records, each with the pop-up it was sold at.
function PopUpsTab({ popups, sales, onChanged, showToast }) {
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);
  const today = getLocalDate();

  const stats = {};
  sales.forEach(sale => {
    if (!sale.popup) return;
    const stat = stats[sale.popup] || (stats[sale.popup] = { revenue: 0, pieces: 0, sales: new Set() });
    stat.revenue += sale.earned;
    stat.pieces += sale.qty;
    stat.sales.add(sale.sale_group || sale.id);
  });
  const statOf = (event) => stats[event.id] || { revenue: 0, pieces: 0, sales: new Set() };
  const totalRevenue = Object.values(stats).reduce((sum, st) => sum + st.revenue, 0);
  const totalPieces = Object.values(stats).reduce((sum, st) => sum + st.pieces, 0);
  const upcoming = popups.filter(p => popupLastDay(p) >= today).sort((a, b) => a.date.localeCompare(b.date) || String(a.start_time || '').localeCompare(String(b.start_time || '')));
  const past = popups.filter(p => popupLastDay(p) < today).sort((a, b) => b.date.localeCompare(a.date));

  const openForm = (event) => setForm(event
    ? { ...event, end_date: event.end_date || '', start_time: String(event.start_time || '').slice(0, 5), end_time: String(event.end_time || '').slice(0, 5), notes: event.notes || '' }
    : { id: null, name: '', venue: '', date: today, end_date: '', start_time: '', end_time: '', notes: '' });

  const save = async (e) => {
    e.preventDefault();
    if (form.end_date && form.end_date < form.date) { alert('The last day cannot be before the first day.'); return; }
    if (form.start_time && form.end_time && form.end_time <= form.start_time && (!form.end_date || form.end_date === form.date)) { alert('The closing time needs to be after the opening time.'); return; }
    setSaving(true);
    const payload = {
      name: form.name.trim(), venue: form.venue.trim(), date: form.date,
      end_date: form.end_date && form.end_date !== form.date ? form.end_date : null,
      start_time: form.start_time || null, end_time: form.end_time || null, notes: form.notes.trim(),
    };
    try {
      if (form.id) await axios.patch(`${API_BASE}popups/${form.id}/`, payload);
      else await axios.post(`${API_BASE}popups/`, payload);
      showToast(form.id ? 'Pop-up updated' : 'Pop-up added');
      setForm(null);
      await onChanged();
    } catch (error) {
      const data = error.response?.data;
      const message = data && typeof data === 'object' ? Object.values(data).flat().join('\n') : error.message;
      alert(`Could not save the pop-up: ${message}`);
    } finally {
      setSaving(false);
    }
  };

  const remove = async (event) => {
    if (!window.confirm(`Remove the pop-up "${event.name}"? Customers will no longer see it.`)) return;
    try {
      await axios.delete(`${API_BASE}popups/${event.id}/`);
      showToast('Pop-up removed');
      await onChanged();
    } catch (error) {
      alert(error.response?.data?.error || `Could not remove the pop-up: ${error.message}`);
    }
  };

  const field = 'w-full border border-stone-300 rounded-lg px-3 py-2 text-sm font-bold text-stone-800 bg-[#f9f6f0] focus:outline-none focus:ring-2 focus:ring-pink-500';
  const eventCard = (event, isUpcoming) => {
    const stat = statOf(event);
    return (
      <div key={event.id} className="bg-white rounded-3xl border border-stone-200 shadow-sm p-5 flex flex-col gap-3 min-w-0">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h4 className="font-black text-lg text-stone-900 leading-tight break-words">{event.name}</h4>
            <span className="block text-sm font-black text-pink-600 mt-0.5">{popupDates(event)}</span>
            {popupTimes(event) && <span className="block text-xs font-bold text-stone-500">{popupTimes(event)}</span>}
            <span className="block text-sm font-bold text-stone-700 break-words mt-0.5">{event.venue}</span>
          </div>
          {isUpcoming && (
            <span className={`text-[10px] font-black uppercase tracking-widest px-2.5 py-1 rounded-full shrink-0 ${popupIsOn(event, today) ? 'bg-pink-600 text-white' : 'bg-[#eae4dc] text-stone-700'}`}>
              {popupIsOn(event, today) ? 'Today' : 'Upcoming'}
            </span>
          )}
        </div>
        {event.notes && <p className="text-xs text-stone-500 whitespace-pre-line break-words">{event.notes}</p>}
        <div className="grid grid-cols-3 gap-2 bg-[#f9f6f0] border border-stone-200 rounded-2xl p-3 text-center">
          <div><span className="block text-[10px] font-black text-stone-400 uppercase tracking-wider">Revenue</span><span className="font-black text-stone-900 text-sm break-words">{pesos(stat.revenue)}</span></div>
          <div><span className="block text-[10px] font-black text-stone-400 uppercase tracking-wider">Pieces</span><span className="font-black text-stone-900 text-sm">{stat.pieces}</span></div>
          <div><span className="block text-[10px] font-black text-stone-400 uppercase tracking-wider">Sales</span><span className="font-black text-stone-900 text-sm">{stat.sales.size}</span></div>
        </div>
        <div className="flex gap-2">
          <button type="button" onClick={() => openForm(event)} className="flex-1 bg-white hover:bg-stone-50 border border-stone-300 text-stone-700 font-extrabold px-3 py-2 rounded-xl text-sm transition">Edit</button>
          <button type="button" onClick={() => remove(event)} className="flex-1 bg-white hover:bg-rose-50 border border-rose-200 text-rose-600 font-extrabold px-3 py-2 rounded-xl text-sm transition">Remove</button>
        </div>
      </div>
    );
  };

  return (
    <div className="animate-fade-in max-w-6xl mx-auto">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-6">
        <div>
          <h2 className="text-2xl md:text-3xl font-black text-stone-900 tracking-tight">Pop-ups</h2>
          <p className="text-stone-500 text-sm mt-1">Upcoming pop-ups are shown on the customer page. Revenue counts sales recorded with Sold At set to the pop-up.</p>
        </div>
        <button type="button" onClick={() => openForm(null)} className="bg-pink-600 hover:bg-pink-700 text-white font-extrabold px-5 py-2.5 rounded-xl shadow-md text-sm transition shrink-0">+ Add Pop-up</button>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-8">
        <ReportStat label="Pop-up Revenue" value={pesos(totalRevenue)} note="All pop-ups so far" />
        <ReportStat label="Pieces Sold at Pop-ups" value={totalPieces} />
        <ReportStat label="Upcoming Pop-ups" value={upcoming.length} note="Shown to customers" />
      </div>

      <h3 className="font-black text-stone-900 text-base mb-3">Upcoming &amp; Today</h3>
      {upcoming.length === 0 ? (
        <p className="bg-white rounded-3xl border-2 border-dashed border-stone-200 p-8 text-center text-sm font-bold text-stone-400 mb-8">No upcoming pop-ups. Add one and customers will see it.</p>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 mb-8">{upcoming.map(event => eventCard(event, true))}</div>
      )}

      {past.length > 0 && (
        <>
          <h3 className="font-black text-stone-900 text-base mb-3">Past Pop-ups</h3>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">{past.map(event => eventCard(event, false))}</div>
        </>
      )}

      {form && (
        <div className="fixed inset-0 bg-stone-900/60 backdrop-blur-sm flex items-center justify-center p-4 z-50" onClick={() => !saving && setForm(null)}>
          <form onSubmit={save} onClick={(e) => e.stopPropagation()} className="bg-white rounded-3xl shadow-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto p-6 space-y-4">
            <div className="flex justify-between items-center">
              <h3 className="font-black text-xl text-stone-900">{form.id ? 'Edit Pop-up' : 'Add Pop-up'}</h3>
              <button type="button" onClick={() => setForm(null)} className="text-stone-400 hover:text-stone-600 font-bold text-lg" aria-label="Close">✖</button>
            </div>
            <div>
              <label className="block text-xs font-bold text-stone-600 uppercase mb-1">Event name</label>
              <input required maxLength={120} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Weekend Bazaar" className={field} />
            </div>
            <div>
              <label className="block text-xs font-bold text-stone-600 uppercase mb-1">Venue</label>
              <input required maxLength={255} value={form.venue} onChange={(e) => setForm({ ...form, venue: e.target.value })} placeholder="e.g. Centrio Mall, Cagayan de Oro" className={field} />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-bold text-stone-600 uppercase mb-1">First day</label>
                <input type="date" required value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} className={field} />
              </div>
              <div>
                <label className="block text-xs font-bold text-stone-600 uppercase mb-1">Last day <span className="normal-case text-stone-400">(if more than one)</span></label>
                <input type="date" min={form.date} value={form.end_date} onChange={(e) => setForm({ ...form, end_date: e.target.value })} className={field} />
              </div>
              <div>
                <label className="block text-xs font-bold text-stone-600 uppercase mb-1">Opens <span className="normal-case text-stone-400">(optional)</span></label>
                <input type="time" value={form.start_time} onChange={(e) => setForm({ ...form, start_time: e.target.value })} className={field} />
              </div>
              <div>
                <label className="block text-xs font-bold text-stone-600 uppercase mb-1">Closes <span className="normal-case text-stone-400">(optional)</span></label>
                <input type="time" value={form.end_time} onChange={(e) => setForm({ ...form, end_time: e.target.value })} className={field} />
              </div>
            </div>
            <div>
              <label className="block text-xs font-bold text-stone-600 uppercase mb-1">Notes for customers <span className="normal-case text-stone-400">(optional)</span></label>
              <textarea rows={3} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} placeholder="e.g. Booth 12, near the entrance" className={field} />
            </div>
            <button type="submit" disabled={saving} className="w-full bg-pink-600 hover:bg-pink-700 disabled:opacity-50 text-white font-black py-3 rounded-xl shadow-md transition">{saving ? 'Saving…' : form.id ? 'Save Changes' : 'Add Pop-up'}</button>
          </form>
        </div>
      )}
    </div>
  );
}

// The owner's page for staff: add an account, change its password, turn it off or on, and see what
// staff did (logins, sales recorded, edited or deleted, status changes).
const ACTIVITY_LABELS = { login: 'Logged in', record_sale: 'Recorded a sale', edit_sale: 'Edited a sale', delete_sale: 'Deleted a sale', sale_status: 'Changed a status' };
const manilaTime = (iso) => (iso ? new Date(iso).toLocaleString('en-PH', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');

function StaffTab({ showToast }) {
  const [accounts, setAccounts] = useState([]);
  const [activity, setActivity] = useState([]);
  const [form, setForm] = useState({ username: '', password: '' });
  const [showPassword, setShowPassword] = useState(false);
  const [saving, setSaving] = useState(false);
  const [who, setWho] = useState('All');
  const load = async () => {
    try {
      const [acc, act] = await Promise.all([axios.get(`${API_BASE}staff/`), axios.get(`${API_BASE}activity/`)]);
      setAccounts(acc.data); setActivity(act.data);
    } catch (error) { alert(`Could not load staff accounts: ${error.response?.data?.detail || error.message}`); }
  };
  useEffect(() => { load(); }, []);
  const errorText = (error) => {
    const data = error.response?.data;
    return data && typeof data === 'object' ? Object.values(data).flat().join('\n') : error.message;
  };
  const add = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      await axios.post(`${API_BASE}staff/`, { username: form.username.trim(), password: form.password });
      showToast(`👥 Staff account "${form.username.trim()}" added`);
      setForm({ username: '', password: '' });
      setShowPassword(false);
      await load();
    } catch (error) { alert(`Could not add the account:\n${errorText(error)}`); }
    finally { setSaving(false); }
  };
  const resetPassword = async (acc) => {
    const password = window.prompt(`New password for "${acc.username}" (at least 8 characters, not too common):`);
    if (!password) return;
    try { await axios.patch(`${API_BASE}staff/${acc.id}/`, { password }); showToast('🔑 Password changed'); }
    catch (error) { alert(`Could not change the password:\n${errorText(error)}`); }
  };
  const setActive = async (acc, isActive) => {
    if (!isActive && !window.confirm(`Turn off "${acc.username}"? They are signed out and cannot log in until you turn the account back on.`)) return;
    try { await axios.patch(`${API_BASE}staff/${acc.id}/`, { is_active: isActive }); showToast(isActive ? 'Account turned on' : 'Account turned off'); await load(); }
    catch (error) { alert(`Could not update the account:\n${errorText(error)}`); }
  };
  const field = 'border border-stone-300 rounded-xl px-3 py-2 text-sm font-bold text-stone-800 bg-[#f9f6f0] focus:outline-none focus:ring-2 focus:ring-pink-500';
  const shown = who === 'All' ? activity : activity.filter(a => a.username === who);
  return (
    <div className="animate-fade-in max-w-6xl mx-auto">
      <div className="mb-6">
        <h2 className="text-2xl md:text-3xl font-black text-stone-900 tracking-tight">Staff &amp; Activity</h2>
        <p className="text-stone-500 text-sm mt-1">Staff accounts see only the Product Gallery and Sales History, never cost or profit. They can record, edit and delete sales; everything they do is logged below.</p>
      </div>

      <div className="bg-white rounded-3xl shadow-sm border border-stone-200 overflow-hidden mb-6">
        <div className="p-5 border-b border-stone-200 bg-[#f2ece4]"><h3 className="font-black text-stone-900 text-base">Staff Accounts</h3></div>
        <form onSubmit={add} className="p-5 flex flex-wrap items-end gap-3 border-b border-stone-100">
          <label className="flex flex-col gap-1 text-[10px] font-black text-stone-500 uppercase">Username
            <input required maxLength={150} autoComplete="off" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} className={`${field} normal-case`} />
          </label>
          <label className="flex flex-col gap-1 text-[10px] font-black text-stone-500 uppercase">Password
            <span className="relative">
              <input required type={showPassword ? 'text' : 'password'} autoComplete="new-password" aria-label="Password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} className={`${field} normal-case pr-10 w-full`} />
              <button type="button" onClick={() => setShowPassword(v => !v)} aria-label={showPassword ? 'Hide password' : 'Show password'} title={showPassword ? 'Hide password' : 'Show password'} className="absolute inset-y-0 right-0 px-3 flex items-center text-stone-500 hover:text-pink-600">
                <VisibilityIcon hidden={!showPassword} />
              </button>
            </span>
          </label>
          <button type="submit" disabled={saving} className="bg-pink-600 hover:bg-pink-700 disabled:opacity-50 text-white font-extrabold px-5 py-2.5 rounded-xl shadow-md text-sm transition">{saving ? 'Adding…' : '+ Add Staff Account'}</button>
        </form>
        {accounts.length === 0 ? (
          <p className="p-6 text-center text-sm font-bold text-stone-400">No staff accounts yet.</p>
        ) : (
          <div className="divide-y divide-stone-100">
            {accounts.map(acc => (
              <div key={acc.id} className="flex flex-wrap items-center gap-3 p-4 sm:px-5">
                <div className="min-w-0 flex-1">
                  <span className="block font-black text-stone-900 text-sm">{acc.username}</span>
                  <span className="block text-xs font-bold text-stone-500">{acc.is_active ? 'Active' : 'Turned off'}{acc.last_login ? ` · last login ${manilaTime(acc.last_login)}` : ' · never logged in'}</span>
                </div>
                <button type="button" onClick={() => resetPassword(acc)} className="bg-white hover:bg-stone-50 border border-stone-300 text-stone-700 font-extrabold px-3 py-1.5 rounded-lg text-xs transition">Change Password</button>
                <button type="button" onClick={() => setActive(acc, !acc.is_active)} className={`font-extrabold px-3 py-1.5 rounded-lg text-xs border transition ${acc.is_active ? 'bg-rose-50 hover:bg-rose-100 border-rose-200 text-rose-600' : 'bg-emerald-50 hover:bg-emerald-100 border-emerald-200 text-emerald-700'}`}>{acc.is_active ? 'Turn Off' : 'Turn On'}</button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="bg-white rounded-3xl shadow-sm border border-stone-200 overflow-hidden">
        <div className="p-5 border-b border-stone-200 bg-[#f2ece4] flex flex-wrap justify-between items-center gap-3">
          <h3 className="font-black text-stone-900 text-base">Activity Log</h3>
          <div className="flex items-center gap-2">
            <select aria-label="Staff account" value={who} onChange={(e) => setWho(e.target.value)} className="border border-stone-300 rounded-lg px-2 py-1.5 text-xs font-bold bg-white">
              <option value="All">All staff</option>
              {[...new Set(activity.map(a => a.username))].sort().map(u => <option key={u} value={u}>{u}</option>)}
            </select>
            <button type="button" onClick={load} className="bg-white hover:bg-stone-50 border border-stone-300 text-stone-700 font-extrabold px-3 py-1.5 rounded-lg text-xs transition">Refresh</button>
          </div>
        </div>
        {shown.length === 0 ? (
          <p className="p-6 text-center text-sm font-bold text-stone-400">Nothing yet. Staff logins and the sales they record, edit or delete show here.</p>
        ) : (
          <div className="divide-y divide-stone-100" data-activity>
            {shown.map(a => (
              <div key={a.id} className="p-4 sm:px-5 flex flex-col sm:flex-row sm:items-baseline gap-1 sm:gap-4">
                <span className="text-xs font-bold text-stone-500 sm:w-44 shrink-0">{manilaTime(a.created_at)}</span>
                <span className="text-xs font-black text-stone-900 sm:w-24 shrink-0">{a.username}</span>
                <div className="min-w-0">
                  <span className="block text-[10px] font-black uppercase tracking-wider text-pink-700">{ACTIVITY_LABELS[a.action] || a.action}</span>
                  <span className="block text-sm font-semibold text-stone-700 break-words">{a.summary}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// Archived items, by batch, each with when it was archived; restore one item or a whole batch.
function ArchivedItemsTab({ items, onRestore }) {
  const batches = {};
  items.forEach(g => { (batches[String(g.batch_name || 'Uncategorized')] ||= []).push(g); });
  const names = Object.keys(batches).sort((a, b) => a.localeCompare(b));
  const archivedOn = (g) => (g.archived_at ? new Date(g.archived_at).toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric' }) : '');
  return (
    <div className="animate-fade-in max-w-6xl mx-auto">
      <div className="mb-6">
        <h2 className="text-2xl md:text-3xl font-black text-stone-900 tracking-tight">Archived Items</h2>
        <p className="text-stone-500 text-sm mt-1">Put-away items: hidden from the gallery and the customer page, and not for sale. Their sales stay in the history and reports. Archive from the Batch Tracker.</p>
      </div>
      {names.length === 0 ? (
        <p className="bg-white rounded-3xl border-2 border-dashed border-stone-200 p-10 text-center text-sm font-bold text-stone-400">Nothing archived. Archive a batch or an item from the Batch Tracker.</p>
      ) : names.map(name => (
        <div key={name} className="bg-white rounded-3xl shadow-sm border border-stone-200 overflow-hidden mb-6">
          <div className="p-4 sm:p-5 border-b border-stone-200 bg-[#f2ece4] flex flex-wrap justify-between items-center gap-3">
            <div className="min-w-0">
              <h3 className="font-black text-stone-900 text-base break-words">Batch: {name}</h3>
              <span className="text-xs font-bold text-stone-500">{batches[name].length} archived item{batches[name].length === 1 ? '' : 's'}</span>
            </div>
            <button type="button" onClick={() => onRestore({ batchName: name })} className="bg-white hover:bg-stone-50 border border-stone-300 text-stone-800 font-extrabold px-4 py-2 rounded-xl text-xs shadow-sm transition">♻️ Restore Batch</button>
          </div>
          <div className="divide-y divide-stone-100">
            {batches[name].sort((a, b) => String(a.name).localeCompare(String(b.name))).map(g => (
              <div key={g.id} className="flex items-center gap-3 p-3 sm:px-5">
                {g.image ? <img src={g.image} alt="" className="w-12 h-12 rounded-lg object-cover border border-stone-200 shrink-0 grayscale" /> : <div className="w-12 h-12 rounded-lg bg-[#f2ece4] flex items-center justify-center text-xl shrink-0">👗</div>}
                <div className="min-w-0 flex-1">
                  <span className="block font-black text-stone-900 text-sm truncate">{g.name}{normColorKey(g.color) ? ` · ${g.color}` : ''}</span>
                  <span className="block text-xs font-bold text-stone-500">{g.category || 'Uncategorized'} · {parseInt(g.total_pieces) || 0} pcs left{archivedOn(g) ? ` · archived ${archivedOn(g)}` : ''}</span>
                </div>
                <button type="button" onClick={() => onRestore({ ids: [g.id] })} className="shrink-0 bg-white hover:bg-stone-50 border border-stone-300 text-stone-700 font-extrabold px-3 py-1.5 rounded-lg text-xs transition">Restore</button>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function AdminDashboard() {
  const navigate = useNavigate();
  const [activeTab, setActiveTab] = useState('inventory');
  // 'owner' or 'staff' (staff see only the Product Gallery and Sales History, without cost or profit).
  const [role, setRole] = useState(null);
  const [username, setUsername] = useState('');
  const isStaff = role === 'staff';
  useEffect(() => {
    axios.get(`${API_BASE}auth/me/`)
      .then(res => { setRole(res.data.role); setUsername(res.data.username); })
      // A server from before staff accounts has only the owner; on any other error show the limited
      // view (the server enforces what each account may do either way).
      .catch(err => setRole(err.response?.status === 404 ? 'owner' : 'staff'));
  }, []);
  const [garments, setGarments] = useState([]);
  const [salesHistory, setSalesHistory] = useState([]);
  const [expenses, setExpenses] = useState([]);
  const [onlineOrders, setOnlineOrders] = useState([]);
  // The online order whose discount is being set, with the discount inputs.
  const [discountOrder, setDiscountOrder] = useState(null);
  const [preOrders, setPreOrders] = useState([]); 
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState(null);
  const [toastMessage, setToastMessage] = useState(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [activeCategory, setActiveCategory] = useState('All');
  const [activeSize, setActiveSize] = useState('All');
  const [activeStock, setActiveStock] = useState('All');
  const [selectedDate, setSelectedDate] = useState(getLocalDate());
  
  const [historyFilterDate, setHistoryFilterDate] = useState('');
  const [historyFilterStatus, setHistoryFilterStatus] = useState('All');
  
  const [analyticsFilterBatch, setAnalyticsFilterBatch] = useState('All');

  const [zoomedImage, setZoomedImage] = useState(null); // { photos, index } shown in the photo viewer
  const [modalPhotoIdx, setModalPhotoIdx] = useState(0);
  const [viewPreOrder, setViewPreOrder] = useState(null); 

  const [showAddBatchModal, setShowAddBatchModal] = useState(false);
  const [batchSaving, setBatchSaving] = useState(false);
  const batchSaveLock = useRef(false); // blocks a second save while one is in flight (state updates are too slow to guard double clicks)
  const [showEditModal, setShowEditModal] = useState(false);
  const [showExpenseModal, setShowExpenseModal] = useState(false);
  const [showEditExpenseModal, setShowEditExpenseModal] = useState(false);
  
  const [showPreOrderModal, setShowPreOrderModal] = useState(false);

  const [showEditPreOrderModal, setShowEditPreOrderModal] = useState(false);

  const [showRenameBatchModal, setShowRenameBatchModal] = useState(false);
  const [batchRenameState, setBatchRenameState] = useState({ oldName: '', newName: '' });

  const [productModal, setProductModal] = useState({ show: false, garment: null, mode: 'sell', size: 'M', quantity: 1 });
  // The sale being put together: one line per product + size, recorded together as one sale.
  const [saleCart, setSaleCart] = useState([]);
  const [showCheckout, setShowCheckout] = useState(false);
  const [checkoutPromo, setCheckoutPromo] = useState({ promo_code: '', discount_type: 'amount', discount_value: '' });
  const [checkoutPayment, setCheckoutPayment] = useState('');
  const [checkoutSplit, setCheckoutSplit] = useState([]);
  const [checkoutPopup, setCheckoutPopup] = useState('');
  const [checkoutNote, setCheckoutNote] = useState('');
  // The description being written in the product window (null while not editing).
  const [descDraft, setDescDraft] = useState(null);
  const [descSaving, setDescSaving] = useState(false);
  const [popups, setPopups] = useState([]);
  // Profit figures in the Product Gallery can be hidden, e.g. while a customer is looking; remembered on this device.
  const [showProfitPref, setShowProfit] = useState(() => { try { return localStorage.getItem('fleurette_hide_profit') !== '1'; } catch { return true; } });
  const showProfit = showProfitPref && !isStaff;
  const toggleProfit = () => setShowProfit(prev => {
    try { localStorage.setItem('fleurette_hide_profit', prev ? '1' : '0'); } catch { /* storage unavailable */ }
    return !prev;
  });
  const [recordingSale, setRecordingSale] = useState(false);
  // A recorded sale being edited: its records (new quantities), new items, and its promo discount.
  const [editSale, setEditSale] = useState(null);
  const [selectedBatch, setSelectedBatch] = useState(null);
  const [batchFilter, setBatchFilter] = useState({ search: '', status: 'All', visibility: 'All', stock: 'All', sort: 'pieces' });
  // Filters for the items inside the open batch; each batch opens with none.
  const [itemFilter, setItemFilter] = useState({ search: '', category: 'All', size: 'All', stock: 'All', sort: 'name' });
  useEffect(() => { setItemFilter({ search: '', category: 'All', size: 'All', stock: 'All', sort: 'name' }); }, [selectedBatch]);

  const [newBatch, setNewBatch] = useState({
    batch_name: '', batch_status: 'On-hand', styles: [{ id: Date.now(), name: '', category: '', color: '', cost_price: '', cost_vnd: '', tax_on: false, selling_price: '', image: null, extra_photos: [], sizes: { S: 0, M: 0, L: 0, XL: 0 } }]
  });

  const [editGarment, setEditGarment] = useState({
    id: null, batch_name: '', name: '', category: '', color: '', cost_price: '', selling_price: '', image: null, previewUrl: null, sizes: { S: 0, M: 0, L: 0, XL: 0 }
  });

  const [newExpense, setNewExpense] = useState({
    title: '', amount: '', date: getLocalDate(), batch_name: '',
    isDetailed: false, breakdown: [{ name: '', cost: '' }]
  });

  const [editExpense, setEditExpense] = useState({
    id: null, title: '', amount: '', date: '', batch_name: '',
    isDetailed: false, breakdown: [{ name: '', cost: '' }]
  });

  // State for multiple items in Pre-order
  const [newPreOrder, setNewPreOrder] = useState({
    customer_name: '', recipient_name: '', contact_number: '', address: '',
    items: [emptyPreOrderItem()], price: '', down_payment: '', is_paid: false, balance: '', payment_method: '', ...NO_PROMO
  });

  const [editPreOrder, setEditPreOrder] = useState({
    id: null, customer_name: '', recipient_name: '', contact_number: '', address: '',
    items: [emptyPreOrderItem()], price: '', down_payment: '', is_paid: false, balance: '', payment_method: '', ...NO_PROMO
  });

  const showToast = (message) => { setToastMessage(message); setTimeout(() => setToastMessage(null), 3500); };
  const handleLogout = () => { clearAuth(); navigate('/'); };

  // A batch is Pre-order while any of its garments is still marked Pre-order.
  const batchStatusOf = (batchName) => (garments || []).some(g =>
    String(g?.batch_name || 'Uncategorized') === String(batchName) && g?.batch_status === 'Pre-order') ? 'Pre-order' : 'On-hand';

  const handleSetBatchHidden = async (batchName, hidden) => {
    try {
      await axios.post(`${API_BASE}garments/set-batch-visibility/`, { batch_name: batchName, hidden });
      showToast(hidden ? `Batch "${batchName}" is now hidden from customers` : `Batch "${batchName}" is now visible to customers`);
      await fetchData(true);
    } catch (error) {
      alert(`Could not change the batch visibility: ${JSON.stringify(error.response?.data || error.message)}`);
    }
  };

  const handleSetBatchStatus = async (batchName, batchStatus) => {
    try {
      await axios.post(`${API_BASE}garments/set-batch-status/`, { batch_name: batchName, batch_status: batchStatus });
      showToast(batchStatus === 'Pre-order' ? `Batch "${batchName}" marked as Pre-order` : `📦 Batch "${batchName}" marked as On-hand`);
      await fetchData(true);
    } catch (error) {
      alert(`Could not change the batch status: ${JSON.stringify(error.response?.data || error.message)}`);
    }
  };

  const openAddBatchWizard = (prefillBatchName = '') => {
    setNewBatch({ batch_name: prefillBatchName, batch_status: prefillBatchName ? batchStatusOf(prefillBatchName) : 'On-hand', styles: [{ id: Date.now(), name: '', category: '', color: '', cost_price: '', cost_vnd: '', tax_on: false, selling_price: '', image: null, extra_photos: [], sizes: { S: 0, M: 0, L: 0, XL: 0 } }] });
    setShowAddBatchModal(true);
  };

  const fetchData = async (isBackgroundRefresh = false) => {
    if (!isBackgroundRefresh) setLoading(true);
    setErrorMessage(null);
    try {
      const garmentsRes = await axios.get(`${API_BASE}garments/`);
      const gData = Array.isArray(garmentsRes.data) ? garmentsRes.data : (garmentsRes.data?.results || []);
      const formattedGarments = (gData || []).map(g => ({ ...g, sizes: parseSafeArray(g?.sizes), image: formatImageUrl(g?.image), photos: formatPhotos(g?.photos) }));
      setGarments(formattedGarments);

      if (productModal.show && productModal.garment) {
        const mergedList = mergeGarments(formattedGarments);
        let freshCurrent;
        if (productModal.garment.underlying_garments) {
          freshCurrent = mergedList.find(g => g.name === productModal.garment.name && g.color === productModal.garment.color);
        } else {
          freshCurrent = formattedGarments.find(g => g?.id === productModal.garment.id);
        }
        if (freshCurrent) setProductModal(prev => ({ ...prev, garment: freshCurrent }));
      }

      await fetchSalesHistory();
      await fetchExpenses();
      await fetchPreOrders();
      await fetchOnlineOrders();
      await fetchPopups();
      if (!isBackgroundRefresh) setLoading(false);
    } catch (error) {
      console.error('Error fetching data:', error);
      if (!isBackgroundRefresh) { setErrorMessage('Could not connect to Django server. Please ensure the backend is running and the URL is configured.'); setLoading(false); }
    }
  };

  const fetchSalesHistory = async () => { try { const res = await axios.get(`${API_BASE}sales/history/`); setSalesHistory(Array.isArray(res.data) ? res.data : (res.data?.results || [])); } catch (error) {} };
  const fetchExpenses = async () => { try { const res = await axios.get(`${API_BASE}expenses/`); const eData = Array.isArray(res.data) ? res.data : (res.data?.results || []); setExpenses(eData.map(e => ({ ...e, breakdown: parseSafeArray(e?.breakdown) }))); } catch (error) {} };
  const fetchOnlineOrders = async () => { try { const res = await axios.get(`${API_BASE}online-orders/`); setOnlineOrders(Array.isArray(res.data) ? res.data : (res.data?.results || [])); } catch (error) {} };
  const fetchPopups = async () => { try { const res = await axios.get(`${API_BASE}popups/`); setPopups(Array.isArray(res.data) ? res.data : (res.data?.results || [])); } catch (error) {} };
  const fetchPreOrders = async () => { try { const res = await axios.get(`${API_BASE}preorders/`); setPreOrders(Array.isArray(res.data) ? res.data : (res.data?.results || [])); } catch (error) {} };

  useEffect(() => { fetchData(); }, []);

  const openProductModal = (item, defaultMode = 'sell') => {
    setDescDraft(null);
    const safeSizes = parseSafeArray(item?.sizes);
    const defaultSize = safeSizes.find(s => s?.quantity > 0)?.size || 'S';
    setProductModal({ show: true, garment: item, mode: defaultMode, size: defaultSize, quantity: 1 });
    setModalPhotoIdx(0);
  };

  // Sale total before and after the promo discount, which applies once to the whole sale.
  const cartTotals = (cart, promo) => {
    const subtotal = (cart || []).reduce((sum, line) => sum + line.unit_price * line.quantity, 0);
    const value = parseFloat(promo?.discount_value) || 0;
    const discount = Math.max(0, Math.round((promo?.discount_type === 'percent' ? subtotal * value / 100 : value) * 100) / 100);
    return { subtotal, discount, total: subtotal - discount };
  };
  const cartPieces = saleCart.reduce((sum, line) => sum + line.quantity, 0);

  // Adds the product open in the sell screen to the cart (same product + size adds up on one line).
  const addToSale = (openCheckout) => {
    const g = productModal.garment;
    const quantity = parseInt(productModal.quantity) || 0;
    if (!g || quantity <= 0) return;
    const isMerged = g.underlying_garments && g.underlying_garments.length > 0;
    const key = isMerged
      ? `m|${normNameKey(g.name)}|${normColorKey(g.color)}|${normNameKey(g.category)}|${productModal.size}`
      : `g|${g.id}|${productModal.size}`;
    const inStock = parseInt(parseSafeArray(g.sizes).find(s => s?.size === productModal.size)?.quantity) || 0;
    const alreadyInSale = saleCart.find(line => line.key === key)?.quantity || 0;
    if (alreadyInSale + quantity > inStock) {
      alert(`Only ${inStock} of ${g.name} (${displaySize(productModal.size)}) in stock${alreadyInSale ? `, and ${alreadyInSale} already in your cart` : ''}.`);
      return;
    }
    const line = {
      key, quantity, size: productModal.size,
      name: g.name, color: g.color, category: g.category,
      garment_id: isMerged ? null : g.id,
      batch_name: isMerged ? '' : g.batch_name,
      unit_price: latestPriceOf(g, parseFloat(g.selling_price) || 0),
      image: g.image || null,
      max: inStock
    };
    setSaleCart(prev => prev.some(l => l.key === key)
      ? prev.map(l => l.key === key ? { ...l, quantity: l.quantity + quantity } : l)
      : [...prev, line]);
    setProductModal({ show: false, garment: null, mode: 'sell', size: 'M', quantity: 1 });
    if (openCheckout) startCheckout();
    else showToast(`🛍️ Added ${quantity} pc(s) of ${g.name} (${displaySize(productModal.size)}) to the cart`);
  };

  const changeCartQuantity = (key, quantity) => setSaleCart(prev => prev.map(l => l.key === key ? { ...l, quantity: Math.max(1, Math.min(l.max, quantity)) } : l));
  const removeFromCart = (key) => setSaleCart(prev => prev.filter(l => l.key !== key));

  // One description per style: saving it on any batch record gives it to every colour and batch.
  const saveDescription = async () => {
    const record = productModal.garment?.underlying_garments?.[0] || productModal.garment;
    if (!record?.id || descSaving) return;
    setDescSaving(true);
    try {
      const formData = new FormData();
      formData.append('description', String(descDraft || '').trim());
      await axios.patch(`${API_BASE}garments/${record.id}/`, formData, { headers: { 'Content-Type': 'multipart/form-data' } });
      setDescDraft(null);
      showToast('Description saved');
      await fetchData(true);
    } catch (error) {
      alert(`Could not save the description: ${error.response?.data?.description?.[0] || error.message}`);
    } finally {
      setDescSaving(false);
    }
  };

  // Checkout starts on the pop-up running today, if there is one.
  const startCheckout = () => {
    setCheckoutPopup(String(popups.find(p => popupIsOn(p, getLocalDate()))?.id || ''));
    setShowCheckout(true);
  };

  // Records every item in the cart as one sale (all or nothing on the server).
  const handleRecordCartSale = async () => {
    if (saleCart.length === 0 || recordingSale) return;
    const { subtotal, discount, total } = cartTotals(cartPieceLines(saleCart), checkoutPromo);
    if (discount > subtotal) { alert(`The discount (₱${discount.toFixed(2)}) is more than the sale (₱${subtotal.toFixed(2)}).`); return; }
    if (!checkoutPayment) { alert('Choose the mode of payment first.'); return; }
    if (checkoutPayment === SPLIT_PAYMENT) {
      const splitError = splitPaymentError(checkoutSplit, total);
      if (splitError) { alert(splitError); return; }
    }
    setRecordingSale(true);
    try {
      await axios.post(`${API_BASE}garments/record-sale/`, {
        items: saleCart.map(l => l.garment_id
          ? { garment_id: l.garment_id, size: l.size, quantity: l.quantity }
          : { name: l.name, color: l.color, category: l.category, size: l.size, quantity: l.quantity }),
        discount: discount.toFixed(2),
        promo_code: String(checkoutPromo.promo_code || '').trim(),
        payment_method: checkoutPayment,
        payment_split: splitPayload(checkoutPayment, checkoutSplit),
        popup: checkoutPopup || null,
        note: checkoutNote.trim()
      });
      showToast(`🌸 Sale Recorded! ${cartPieces} pc(s) for ₱${total.toFixed(2)}${discount > 0 ? ` (₱${discount.toFixed(2)} off)` : ''}`);
      setSaleCart([]);
      setCheckoutPromo({ promo_code: '', discount_type: 'amount', discount_value: '' });
      setCheckoutPayment('');
      setCheckoutSplit([]);
      setCheckoutPopup('');
      setCheckoutNote('');
      setShowCheckout(false);
      await fetchData(true);
    } catch (error) {
      const data = error.response?.data;
      if (Array.isArray(data?.shortages)) {
        alert(`Not enough stock, so nothing was recorded:\n\n${data.shortages.map(sh => `• ${sh.item}${sh.color ? ` (${sh.color})` : ''} size ${displaySize(sh.size)}: ${sh.requested} wanted, only ${sh.available} in stock`).join('\n')}`);
      } else {
        const detail = (data && typeof data === 'object' ? (data.error || data.detail) : null)
          || (error.response ? `server responded HTTP ${error.response.status}` : error.message);
        alert(`Could not record the sale: ${detail}`);
      }
      await fetchData(true);
    } finally {
      setRecordingSale(false);
    }
  };

  const handleRestockSubmit = async (e) => {
    e.preventDefault();
    try {
      const isMergedGarment = productModal.garment.underlying_garments && productModal.garment.underlying_garments.length > 0;
      const targetGarmentId = isMergedGarment ? [...productModal.garment.underlying_garments].sort((a, b) => b.id - a.id)[0].id : productModal.garment.id;
      await axios.patch(`${API_BASE}garments/${targetGarmentId}/update_stock/`, { size: productModal.size, change: Math.abs(productModal.quantity), is_sale: false });
      showToast(`📦 Restocked! Added ${productModal.quantity} pc(s) to ${productModal.garment.name} (${displaySize(productModal.size)})`);
      setProductModal({ show: false, garment: null, mode: 'sell', size: 'M', quantity: 1 });
      await fetchData(true);
    } catch (error) { alert('Could not restock item.'); }
  };

  const handleBatchStyleChange = (index, field, value) => { const updatedStyles = [...newBatch.styles]; updatedStyles[index][field] = value; setNewBatch({ ...newBatch, styles: updatedStyles }); };
  const handleBatchStyleFields = (index, changes) => setNewBatch({ ...newBatch, styles: newBatch.styles.map((st, i) => (i === index ? { ...st, ...changes } : st)) });

  // Finds an existing style by name (ignoring case and surrounding spaces). If the name exists in
  // several batches/categories, prefers the record in the batch being added to.
  const findStyleByName = (name, batchName) => {
    const key = String(name || '').trim().toLowerCase();
    if (!key) return null;
    const matches = (garments || []).filter(g => String(g?.name || '').trim().toLowerCase() === key);
    const targetBatch = String(batchName || 'Uncategorized').trim().toLowerCase();
    return matches.find(g => String(g?.batch_name || 'Uncategorized').trim().toLowerCase() === targetBatch) || matches[0] || null;
  };

  // Photo that a new style of this name and colour will get from the server (same rule as the backend).
  const findPhotoForStyle = (name, color) => {
    const key = String(name || '').trim().toLowerCase();
    if (!key) return null;
    const matches = (garments || []).filter(g => g?.image && String(g?.name || '').trim().toLowerCase() === key && normColorKey(g?.color) === normColorKey(color));
    return matches.length ? matches[matches.length - 1].image : null;
  };

  // Fills the style's category, cost and selling price from the existing style with the same name.
  const autofillStyleFromName = (index, name) => {
    const existing = findStyleByName(name, newBatch.batch_name);
    if (!existing) return;
    const updatedStyles = [...newBatch.styles];
    updatedStyles[index] = {
      ...updatedStyles[index],
      category: existing.category || '',
      ...costFormFields(existing),
      selling_price: existing.selling_price,
    };
    setNewBatch({ ...newBatch, styles: updatedStyles });
  };
  const handleBatchSizeChange = (index, size, value) => { const updatedStyles = [...newBatch.styles]; updatedStyles[index].sizes[size] = value; setNewBatch({ ...newBatch, styles: updatedStyles }); };
  const addStyleToBatch = () => { setNewBatch({ ...newBatch, styles: [...newBatch.styles, { id: Date.now(), name: '', category: '', color: '', cost_price: '', cost_vnd: '', tax_on: false, selling_price: '', image: null, extra_photos: [], sizes: { S: 0, M: 0, L: 0, XL: 0 } }] }); };
  const removeStyleFromBatch = (index) => { const updatedStyles = newBatch.styles.filter((_, i) => i !== index); setNewBatch({ ...newBatch, styles: updatedStyles }); };

  // The batch record a style row is added to: same name, batch, colour and category (none for a new item).
  const findBatchGarment = (style, batchName) => activeGarments.find(g =>
    String(g?.name || '').toLowerCase().trim() === String(style.name || '').toLowerCase().trim() &&
    String(g?.batch_name || 'Uncategorized').toLowerCase().trim() === String(batchName || 'Uncategorized').toLowerCase().trim() &&
    normColorKey(g?.color) === normColorKey(style.color) &&
    String(g?.category || '').toLowerCase().trim() === String(style.category || '').toLowerCase().trim()
  );

  const handleCreateBatch = async (e) => {
    e.preventDefault();
    if (batchSaveLock.current) return;
    batchSaveLock.current = true;
    setBatchSaving(true);
    const photoProblems = [];
    try {
      for (const style of newBatch.styles) {
        if (!style.name) continue; 
        const batchName = newBatch.batch_name || 'Uncategorized';

        const existingGarment = findBatchGarment(style, batchName);
        let savedId;

        const formData = new FormData();
        formData.append('batch_name', batchName);
        formData.append('name', style.name.trim());
        if (existingGarment) {
          const mergedSizes = { S: 0, M: 0, L: 0, XL: 0 };
          const currentSizeMap = {};
          parseSafeArray(existingGarment.sizes).forEach(s => { currentSizeMap[s?.size] = s?.quantity; });
          ['S', 'M', 'L', 'XL'].forEach(sizeLabel => { mergedSizes[sizeLabel] = (currentSizeMap[sizeLabel] || 0) + parseInt(style.sizes[sizeLabel] || 0); });
          formData.append('category', style.category || existingGarment.category || 'Uncategorized');
          formData.append('color', style.color || existingGarment.color || 'N/A');
          appendCostFields(formData, style);
          formData.append('selling_price', style.selling_price || existingGarment.selling_price);
          formData.append('initial_sizes', JSON.stringify(mergedSizes));
          if (style.image) formData.append('image', style.image);
          await axios.patch(`${API_BASE}garments/${existingGarment.id}/`, formData, { headers: { 'Content-Type': 'multipart/form-data' } });
          savedId = existingGarment.id;
        } else {
          formData.append('category', style.category || 'Uncategorized');
          formData.append('color', style.color || 'N/A');
          appendCostFields(formData, style, 0);
          formData.append('selling_price', style.selling_price || 0);
          formData.append('initial_sizes', JSON.stringify(style.sizes));
          if (style.image) formData.append('image', style.image);
          const { data } = await axios.post(`${API_BASE}garments/`, formData, { headers: { 'Content-Type': 'multipart/form-data' } });
          savedId = data.id;
        }
        if ((style.extra_photos || []).length > 0) {
          try {
            const photos = new FormData();
            for (const f of style.extra_photos) photos.append('images', await shrinkImageFile(f));
            await axios.post(`${API_BASE}garments/${savedId}/photos/`, photos, { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 120000 });
          } catch (error) {
            photoProblems.push(`${style.name.trim()}: ${error.response?.data?.error || error.message}`);
          }
        }
      }
      // The whole batch (including styles already in it) takes the status chosen in the form.
      await axios.post(`${API_BASE}garments/set-batch-status/`, { batch_name: newBatch.batch_name || 'Uncategorized', batch_status: newBatch.batch_status || 'On-hand' });
      setShowAddBatchModal(false);
      setNewBatch({ batch_name: '', batch_status: 'On-hand', styles: [{ id: Date.now(), name: '', category: '', color: '', cost_price: '', cost_vnd: '', tax_on: false, selling_price: '', image: null, extra_photos: [], sizes: { S: 0, M: 0, L: 0, XL: 0 } }] });
      showToast(`✨ Successfully imported Batch: ${newBatch.batch_name || 'Uncategorized'}!`);
      await fetchData(true);
      if (photoProblems.length) alert(`The batch was saved, but some extra photos could not be added:\n\n${photoProblems.join('\n')}\n\nYou can add them in Edit Style Details.`);
    } catch (error) { alert('Error uploading batch. Ensure the backend database matches the frontend changes.'); }
    finally { batchSaveLock.current = false; setBatchSaving(false); }
  };

  const openRenameBatchModal = (oldName) => { setBatchRenameState({ oldName, newName: oldName }); setShowRenameBatchModal(true); };
  const handleRenameBatchSubmit = async (e) => {
    e.preventDefault();
    const { oldName, newName } = batchRenameState;
    if (!newName.trim() || newName.trim() === oldName) { setShowRenameBatchModal(false); return; }
    try {
      const itemsToUpdate = (garments || []).filter(g => (g?.batch_name || 'Uncategorized') === oldName);
      for (const item of itemsToUpdate) {
        const formData = new FormData();
        formData.append('batch_name', newName.trim());
        await axios.patch(`${API_BASE}garments/${item.id}/`, formData);
      }
      // Expenses and sales records carry the batch name too, so they stay with the renamed batch.
      for (const exp of (expenses || []).filter(x => x?.batch_name === oldName)) {
        await axios.patch(`${API_BASE}expenses/${exp.id}/`, { batch_name: newName.trim() });
      }
      for (const sale of (salesHistory || []).filter(s => (s?.batch_name || 'Uncategorized') === oldName)) {
        await axios.patch(`${API_BASE}sales/history/${sale.id}/`, { batch_name: newName.trim() });
      }
      if (selectedBatch === oldName) setSelectedBatch(newName.trim());
      setShowRenameBatchModal(false);
      showToast(`✏️ Batch renamed from "${oldName}" to "${newName.trim()}"!`);
      await fetchData(true);
    } catch (error) { alert('Could not rename batch. Please try again.'); }
  };

  const handleDeleteBatch = async (batchName) => {
    const itemsToDelete = (garments || []).filter(g => (g?.batch_name || 'Uncategorized') === batchName);
    if (!window.confirm(`Are you sure you want to delete "${batchName}"?\n\nThis will permanently delete all ${itemsToDelete.length} item styles inside this batch!`)) return;
    try {
      for (const item of itemsToDelete) { await axios.delete(`${API_BASE}garments/${item.id}/`); }
      if (selectedBatch === batchName) setSelectedBatch(null);
      showToast(`🗑️ Batch "${batchName}" and all its styles have been removed.`);
      await fetchData(true);
    } catch (error) { alert('Could not delete all items in batch.'); }
  };

  const openEditModal = (item) => {
    const sizeMap = { S: 0, M: 0, L: 0, XL: 0 };
    parseSafeArray(item?.sizes).forEach(s => { sizeMap[s?.size] = s?.quantity; });
    setEditGarment({ id: item.id, batch_name: item.batch_name || '', name: item.name || '', category: item.category || '', color: item.color || '', ...costFormFields(item), selling_price: item.selling_price || '', description: item.description || '', image: null, previewUrl: formatImageUrl(item.image), sizes: sizeMap, photos: formatPhotos(item.photos) });
    setProductModal({ show: false, garment: null, mode: 'sell', size: 'M', quantity: 1 });
    setExtraQueue({ files: [], total: 0 });
    setShowEditModal(true);
  };

  const handleUpdateGarment = async (e) => {
    e.preventDefault();
    try {
      const formData = new FormData();
      formData.append('batch_name', editGarment.batch_name); formData.append('name', editGarment.name); formData.append('category', editGarment.category || 'Uncategorized'); formData.append('color', editGarment.color || 'N/A'); appendCostFields(formData, editGarment); formData.append('selling_price', editGarment.selling_price); formData.append('initial_sizes', JSON.stringify(editGarment.sizes)); formData.append('description', String(editGarment.description || '').trim()); if (editGarment.image) formData.append('image', editGarment.image);
      await axios.patch(`${API_BASE}garments/${editGarment.id}/`, formData, { headers: { 'Content-Type': 'multipart/form-data' } });
      setShowEditModal(false); showToast("✏️ Style details updated!"); await fetchData(true);
    } catch (error) { alert('Error saving changes. Check your inputs.'); }
  };

  // Extra photos are saved straight away (they don't wait for "Save Changes"). Picked photos wait in
  // extraQueue and are cropped one at a time; each is saved when its crop is applied.
  const [photoUploading, setPhotoUploading] = useState(false);
  const [extraQueue, setExtraQueue] = useState({ files: [], total: 0 });
  const handleAddExtraPhotos = (fileList) => {
    const files = Array.from(fileList || []).filter(f => f.type.startsWith('image/'));
    if (files.length === 0 || !editGarment.id) return;
    const room = MAX_EXTRA_PHOTOS - (editGarment.photos || []).length;
    if (files.length > room) { alert(`An item can have up to ${MAX_EXTRA_PHOTOS} extra photos. You can add ${Math.max(room, 0)} more.`); return; }
    setExtraQueue({ files, total: files.length });
  };
  const nextExtraPhoto = () => setExtraQueue(prev => ({ ...prev, files: prev.files.slice(1) }));
  const handleSaveExtraPhoto = async (file) => {
    nextExtraPhoto();
    setPhotoUploading(true);
    try {
      const formData = new FormData();
      formData.append('images', await shrinkImageFile(file));
      const { data } = await axios.post(`${API_BASE}garments/${editGarment.id}/photos/`, formData, { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 120000 });
      setEditGarment(prev => ({ ...prev, photos: formatPhotos(data.photos) }));
      showToast('📸 Photo added');
      await fetchData(true);
    } catch (error) {
      alert(`Could not add the photo: ${error.response?.data?.error || error.message}`);
    } finally {
      setPhotoUploading(false);
    }
  };
  const handleDeleteExtraPhoto = async (photoId) => {
    if (!window.confirm('Remove this photo?')) return;
    try {
      const { data } = await axios.delete(`${API_BASE}garments/${editGarment.id}/photos/${photoId}/`);
      setEditGarment(prev => ({ ...prev, photos: formatPhotos(data.photos) }));
      await fetchData(true);
    } catch (error) {
      alert(`Could not remove the photo: ${error.response?.data?.error || error.message}`);
    }
  };

  // Archive or restore: a list of batch records (ids) or a whole batch (batchName).
  const setArchived = async ({ ids, batchName }, archived) => {
    try {
      await axios.post(`${API_BASE}garments/set-archived/`, ids ? { ids, archived } : { batch_name: batchName, archived });
      showToast(archived ? '🗄️ Archived' : '♻️ Restored');
      await fetchData(true);
      return true;
    } catch (error) {
      alert(`Could not ${archived ? 'archive' : 'restore'}: ${error.response?.data?.error || error.message}`);
      return false;
    }
  };
  const piecesText = (n) => `${n} piece${n === 1 ? '' : 's'}`;
  const archiveItem = (item) => {
    const left = parseInt(item?.total_pieces) || 0;
    const colour = normColorKey(item?.color) ? ` (${item.color})` : '';
    if (!window.confirm(`Archive "${item.name}${colour}" from batch "${item.batch_name || 'Uncategorized'}"?\n\nIt will be hidden from the gallery, the Batch Tracker and the customer page, and cannot be sold${left ? ` (its ${piecesText(left)} left stay with it)` : ''}. Its sales stay in the history.\n\nYou can restore it from Archived Items.`)) return;
    setArchived({ ids: [item.id] }, true);
  };
  const archiveBatch = async (batchName) => {
    const items = activeGarments.filter(g => String(g.batch_name || 'Uncategorized') === String(batchName));
    const left = items.reduce((sum, g) => sum + (parseInt(g.total_pieces) || 0), 0);
    if (!window.confirm(`Archive the whole batch "${batchName}" (${items.length} item${items.length === 1 ? '' : 's'})?\n\nIts items will be hidden from the gallery, the Batch Tracker and the customer page, and cannot be sold${left ? ` (${piecesText(left)} left stay with them)` : ''}. Its sales and expenses stay in the history and reports.\n\nYou can restore it from Archived Items.`)) return;
    if (await setArchived({ batchName }, true)) setSelectedBatch(null);
  };

  const handleDeleteGarment = async (id) => {
    if (!window.confirm("Are you sure you want to delete this style? All remaining stock for this item will be removed.")) return;
    try { await axios.delete(`${API_BASE}garments/${id}/`); setShowEditModal(false); setProductModal({ show: false, garment: null, mode: 'sell', size: 'M', quantity: 1 }); showToast("🗑️ Garment style removed."); await fetchData(true); } catch (error) { alert('Could not delete garment. Please try again.'); }
  };

  // Saves every shop record to a JSON file on this computer. Returns true when the file was saved.
  const downloadBackup = async () => {
    try {
      const res = await axios.get(`${API_BASE}backup/`, { responseType: 'blob', timeout: 120000 });
      const url = URL.createObjectURL(res.data);
      const link = document.createElement('a');
      link.href = url;
      link.download = `fleurette-backup-${getLocalDate()}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      showToast('💾 Backup downloaded. Keep it somewhere safe (e.g. Google Drive).');
      return true;
    } catch (error) {
      alert(`Could not download the backup: ${error.response ? `server responded HTTP ${error.response.status}` : error.message}`);
      return false;
    }
  };

  const openOrderDiscount = (order) => {
    const saved = parseFloat(order.discount) || 0;
    setDiscountOrder({ order, promo_code: order.promo_code || '', discount_type: 'amount', discount_value: saved > 0 ? saved.toFixed(2) : '' });
  };
  // Order total before and after the discount being entered.
  const orderDiscountTotals = (entry) => cartTotals([{ unit_price: (parseFloat(entry.order.total) || 0) + (parseFloat(entry.order.discount) || 0), quantity: 1 }], entry);

  const handleSaveOrderDiscount = async () => {
    const { subtotal, discount } = orderDiscountTotals(discountOrder);
    if (discount > subtotal) { alert(`The discount (₱${discount.toFixed(2)}) is more than the order (₱${subtotal.toFixed(2)}).`); return; }
    const { order, promo_code } = discountOrder;
    try {
      await axios.post(`${API_BASE}online-orders/${order.id}/discount/`, { discount: discount.toFixed(2), promo_code: String(promo_code || '').trim() });
      showToast(discount > 0 ? `₱${discount.toFixed(2)} off order ${order.code}` : `Discount removed from order ${order.code}`);
      setDiscountOrder(null);
    } catch (error) {
      alert(`Could not update order ${order.code}: ${error.response?.data?.error || error.message}`);
    }
    await fetchData(true);
  };

  const handleOnlineOrderAction = async (order, action) => {
    if (action === 'cancel' && !window.confirm(`Cancel order ${order.code}? Its held items go back to their batches.`)) return;
    try {
      await axios.post(`${API_BASE}online-orders/${order.id}/${action}/`);
      showToast(action === 'confirm' ? `Order ${order.code} is now a pre-order` : `Order ${order.code} cancelled & stock returned`);
    } catch (error) {
      alert(`Could not update order ${order.code}: ${error.response?.data?.error || error.message}`);
    }
    await fetchData(true);
  };

  const handleFactoryReset = async () => {
    const confirmText = window.prompt('⚠️ WARNING: This will permanently delete ALL data including Batches, Garments, Pre-orders, Expenses, and Sales History.\n\nA backup file will be downloaded first.\n\nType "DELETE" to confirm:');
    if (confirmText === 'DELETE') {
      // Never wipe without a backup on this computer first.
      if (!(await downloadBackup())) { alert('Factory reset cancelled because the backup could not be saved.'); return; }
      setLoading(true);
      try {
        for (const o of onlineOrders) await axios.delete(`${API_BASE}online-orders/${o?.id}/`);
        for (const g of garments) await axios.delete(`${API_BASE}garments/${g?.id}/`); for (const p of preOrders) await axios.delete(`${API_BASE}preorders/${p?.id}/`); for (const e of expenses) await axios.delete(`${API_BASE}expenses/${e?.id}/`); for (const s of salesHistory) await axios.delete(`${API_BASE}sales/history/${s?.id}/`);
        for (const p of popups) await axios.delete(`${API_BASE}popups/${p?.id}/`);
        setActiveTab('inventory'); showToast("🧨 All data has been completely wiped. Fresh start!"); await fetchData(true);
      } catch (error) { alert('Error wiping data. Check connection.'); }
      setLoading(false);
    }
  };

  const handleBreakdownChange = (index, field, value) => { const updated = [...newExpense.breakdown]; updated[index][field] = value; const totalSum = updated.reduce((sum, item) => sum + (parseFloat(item?.cost) || 0), 0); setNewExpense({ ...newExpense, breakdown: updated, amount: totalSum > 0 ? totalSum.toFixed(2) : '' }); };
  const addBreakdownRow = () => setNewExpense({ ...newExpense, breakdown: [...newExpense.breakdown, { name: '', cost: '' }] });
  const removeBreakdownRow = (index) => {
    const updated = newExpense.breakdown.filter((_, i) => i !== index);
    const totalSum = updated.reduce((sum, item) => sum + (parseFloat(item?.cost) || 0), 0);
    setNewExpense({ ...newExpense, breakdown: updated.length ? updated : [{ name: '', cost: '' }], amount: totalSum > 0 ? totalSum.toFixed(2) : '' });
  };
  const handleCreateExpense = async (e) => {
    e.preventDefault();
    try {
      const validBreakdown = newExpense.isDetailed ? newExpense.breakdown.filter(b => String(b?.name || '').trim() !== '' && (parseFloat(b?.cost) || 0) > 0) : [];
      await axios.post(`${API_BASE}expenses/`, { title: newExpense.title, amount: newExpense.amount, date: newExpense.date, batch_name: newExpense.batch_name || '', breakdown: validBreakdown });
      setShowExpenseModal(false);
      setNewExpense({ title: '', amount: '', date: getLocalDate(), batch_name: '', isDetailed: false, breakdown: [{ name: '', cost: '' }] });
      showToast("📈 Batch expense recorded!");
      await fetchData(true);
    } catch (error) { alert('Could not save expense.'); }
  };

  const openEditExpenseModal = (item) => {
    const breakdownList = parseSafeArray(item?.breakdown).length > 0 ? parseSafeArray(item.breakdown) : [{ name: '', cost: '' }];
    setEditExpense({ id: item.id, title: item.title || '', amount: item.amount || '', date: item.date || getLocalDate(), batch_name: item.batch_name || '', isDetailed: parseSafeArray(item.breakdown).length > 0, breakdown: breakdownList });
    setShowEditExpenseModal(true);
  };
  const handleEditBreakdownChange = (index, field, value) => {
    const updated = [...editExpense.breakdown];
    updated[index][field] = value;
    const totalSum = updated.reduce((sum, item) => sum + (parseFloat(item?.cost) || 0), 0);
    setEditExpense({ ...editExpense, breakdown: updated, amount: totalSum > 0 ? totalSum.toFixed(2) : '' });
  };
  const addEditBreakdownRow = () => setEditExpense({ ...editExpense, breakdown: [...editExpense.breakdown, { name: '', cost: '' }] });
  const removeEditBreakdownRow = (index) => {
    const updated = editExpense.breakdown.filter((_, i) => i !== index);
    const totalSum = updated.reduce((sum, item) => sum + (parseFloat(item?.cost) || 0), 0);
    setEditExpense({ ...editExpense, breakdown: updated.length ? updated : [{ name: '', cost: '' }], amount: totalSum > 0 ? totalSum.toFixed(2) : '' });
  };
  const handleUpdateExpense = async (e) => {
    e.preventDefault();
    try {
      const validBreakdown = editExpense.isDetailed ? editExpense.breakdown.filter(b => String(b?.name || '').trim() !== '' && (parseFloat(b?.cost) || 0) > 0) : [];
      await axios.patch(`${API_BASE}expenses/${editExpense.id}/`, { title: editExpense.title, amount: editExpense.amount, date: editExpense.date, batch_name: editExpense.batch_name || '', breakdown: validBreakdown });
      setShowEditExpenseModal(false);
      showToast("✏️ Expense updated!");
      await fetchData(true);
    } catch (error) { alert('Could not update expense.'); }
  };
  const handleDeleteExpense = async (id) => {
    if (!window.confirm("Remove this recorded expense?")) return;
    try { await axios.delete(`${API_BASE}expenses/${id}/`); setShowEditExpenseModal(false); showToast("🗑️ Expense removed."); await fetchData(true); } catch (error) { alert('Could not delete expense.'); }
  };

  // -------------------------------------------------------------
  // MULTI-STYLE PRE-ORDER LOGIC & FIFO
  // -------------------------------------------------------------
  // Sum of (matched garment's selling price * quantity) across an item list — used to
  // auto-suggest the order's total price whenever items/quantities change.
  // A style is listed once in the pre-order form; each colour of it is one merged entry (with its own stock).
  // Names match ignoring case and surrounding spaces, the same way the inventory merges styles.
  const styleVariants = (name) => (mergedGarmentsList || []).filter(g => normNameKey(g?.name) === normNameKey(name));
  const styleVariant = (name, color) => styleVariants(name).find(g => normColorKey(g?.color) === normColorKey(color)) || null;
  // Picking a style selects its colour when it has only one; changing style or colour clears the size.
  const changePreOrderItem = (it, field, value) => {
    if (field === 'item_name') {
      const variants = styleVariants(value);
      return { ...it, item_name: value, color: variants.length === 1 ? String(variants[0].color || '') : '', size: '' };
    }
    if (field === 'color') return { ...it, color: value, size: '' };
    return { ...it, [field]: value };
  };

  // Prices each piece from the batch it will come from: oldest batch with stock first, the order
  // stock is taken in. stockChanges: [{ garmentId, size, qty }] stock returned (or taken) first.
  // Returns [{ price, qty }], one entry per batch a line draws from.
  const piecesFromBatches = (items, stockChanges = []) => {
    const left = {};
    const seen = new Set();
    stockChanges.forEach(({ garmentId, size, qty }) => { left[`${garmentId}|${size}`] = (left[`${garmentId}|${size}`] || 0) + qty; });
    const stockOf = (g, size) => parseSafeArray(g?.sizes)
      .filter(s => !size || s?.size === size)
      .reduce((sum, s) => sum + (parseInt(s?.quantity) || 0), 0);

    return (items || []).flatMap(it => {
      const variant = styleVariant(it.item_name, it.color) || styleVariants(it.item_name)[0];
      const batches = [...(variant?.underlying_garments || [])].sort((a, b) => a.id - b.id);
      // Stock comes out of the oldest batch first, but every piece is priced at the newest batch.
      const latest = parseFloat(batches[batches.length - 1]?.selling_price) || 0;
      let remaining = parseInt(it.quantity) || 0;
      const pieces = [];
      batches.forEach(g => {
        const key = `${g.id}|${it.size}`;
        if (!seen.has(key)) { seen.add(key); left[key] = (left[key] || 0) + stockOf(g, it.size); }
        const take = Math.min(Math.max(0, left[key]), remaining);
        left[key] -= take;
        remaining -= take;
        if (take > 0) pieces.push({ price: latest, qty: take });
      });
      // Pieces beyond the stock (saving refuses these) are priced the same.
      if (remaining > 0) pieces.push({ price: latest, qty: remaining });
      // One price for every piece, so the batches add up to a single line.
      const qty = pieces.reduce((sum, p) => sum + p.qty, 0);
      return qty > 0 ? [{ price: latest, qty }] : [];
    });
  };

  // The price a style and colour sells at now: its newest batch that is for sale.
  const latestPriceOf = (g, fallback = 0) => {
    const variant = (mergedGarmentsList || []).find(m => normNameKey(m?.name) === normNameKey(g?.name)
      && normColorKey(m?.color) === normColorKey(g?.color) && normNameKey(m?.category) === normNameKey(g?.category));
    return variant ? parseFloat(variant.selling_price) || 0 : fallback;
  };

  const unitProfitOf = (g) => (g?.underlying_garments
    ? parseFloat(g.profit_per_piece) || 0
    : latestPriceOf(g, parseFloat(g?.selling_price) || 0) - (parseFloat(g?.cost_price) || 0));

  // Cart lines with the pieces they will really be sold as. A line for one batch record uses that
  // record's price; any other line is taken oldest batch first, after the lines before it.
  const pricedCart = (cart) => {
    const taken = [];
    return (cart || []).map(line => {
      if (line.garment_id) {
        taken.push({ garmentId: line.garment_id, size: line.size, qty: -line.quantity });
        return { ...line, pieces: [{ price: latestPriceOf(line, line.unit_price), qty: line.quantity }] };
      }
      const pieces = piecesFromBatches([{ item_name: line.name, color: line.color, size: line.size, quantity: line.quantity }], taken);
      return { ...line, pieces };
    });
  };
  const cartPieceLines = (cart) => pricedCart(cart).flatMap(line => line.pieces.map(p => ({ unit_price: p.price, quantity: p.qty })));

  // heldItems is stock this order already holds, which is given back on edit.
  const suggestedPreOrderPrice = (items, heldItems = []) => {
    const stockChanges = (heldItems || []).flatMap(h => {
      const allocations = parseSafeArray(h?.allocations);
      if (allocations.length > 0) return allocations.map(a => ({ garmentId: a?.garment_id, size: h?.size, qty: parseInt(a?.quantity) || 0 }));
      const origin = preOrderOriginGarment(garments, h);
      return origin ? [{ garmentId: origin.id, size: h?.size, qty: heldPreOrderQty(h) }] : [];
    });
    return piecesFromBatches(items, stockChanges).reduce((sum, p) => sum + p.price * p.qty, 0);
  };

  // The form's price is before the discount; the order is saved with the price after it.
  const preOrderTotals = (form) => cartTotals([{ unit_price: parseFloat(form.price) || 0, quantity: 1 }], form);
  const withPreOrderBalance = (form) => {
    const { subtotal, total } = preOrderTotals(form);
    const bal = Math.max(0, total - parseFloat(form.down_payment || 0));
    return { ...form, balance: bal.toFixed(2), is_paid: bal <= 0 && subtotal > 0 };
  };
  const withSuggestedPrice = (form, items) => {
    const heldItems = form.id ? preOrderItemList((preOrders || []).find(o => o?.id === form.id)) : [];
    return withPreOrderBalance({ ...form, items, price: suggestedPreOrderPrice(items, heldItems).toFixed(2) });
  };

  const updateNewPreOrderItem = (index, field, value) => {
    const items = newPreOrder.items.map((it, i) => i === index ? changePreOrderItem(it, field, value) : it);
    setNewPreOrder(withSuggestedPrice(newPreOrder, items));
  };
  const addNewPreOrderItemRow = () => setNewPreOrder({ ...newPreOrder, items: [...newPreOrder.items, emptyPreOrderItem()] });
  const removeNewPreOrderItemRow = (index) => {
    const items = newPreOrder.items.filter((_, i) => i !== index);
    setNewPreOrder(withSuggestedPrice(newPreOrder, items));
  };

  const updateEditPreOrderItem = (index, field, value) => {
    const items = editPreOrder.items.map((it, i) => i === index ? changePreOrderItem(it, field, value) : it);
    setEditPreOrder(withSuggestedPrice(editPreOrder, items));
  };
  const addEditPreOrderItemRow = () => setEditPreOrder({ ...editPreOrder, items: [...editPreOrder.items, emptyPreOrderItem()] });
  const removeEditPreOrderItemRow = (index) => {
    const items = editPreOrder.items.filter((_, i) => i !== index);
    setEditPreOrder(withSuggestedPrice(editPreOrder, items));
  };

  // Reserves stock for each line item via the atomic FIFO endpoint. Deliberately
  // best-effort (strict:false) — a pre-order may legitimately reserve against
  // stock that isn't fully available yet, so a shortfall shouldn't block the order.
  // Reserves stock for each item and returns the items annotated with how much was
  // ACTUALLY reserved (`reserved`), which can be less than `quantity` since reservation
  // is best-effort (strict:false). Storing that on the order is what lets restore give
  // back exactly what was taken instead of over-crediting stock that was never deducted.
  const reservePreOrderItems = async (items) => {
    const results = [];
    for (const it of items) {
      let reserved = 0;
      let allocations = [];
      try {
        const garmentMeta = (garments || []).find(g => String(g?.name) === it.item_name && normColorKey(g?.color) === normColorKey(it.color));
        const res = await fifoDeduct({
          name: it.item_name, color: matchColor(it.color), category: garmentMeta?.category,
          size: it.size, quantity: parseInt(it.quantity) || 1, is_sale: false, strict: false
        });
        reserved = res?.deducted || 0;
        // Which batch each reserved piece came from, for batch totals and for returning stock to that batch.
        allocations = Array.isArray(res?.allocations) ? res.allocations : [];
      } catch (err) {
        console.error('Stock reservation failed for', it.item_name, err);
      }
      results.push({ ...it, reserved, allocations });
    }
    return results;
  };

  const restorePreOrderItems = async (items) => {
    for (const it of items) {
      if (!it.item_name || !it.size) continue;
      // Give each reserved piece back to the batch it was taken from, when that batch still exists.
      const allocations = parseSafeArray(it.allocations);
      if (allocations.length > 0) {
        for (const a of allocations) {
          const qty = parseInt(a?.quantity) || 0;
          if (qty <= 0) continue;
          try {
            if ((garments || []).some(g => g?.id === a.garment_id)) {
              await axios.patch(`${API_BASE}garments/${a.garment_id}/update_stock/`, { size: it.size, change: qty, is_sale: false });
            } else {
              const garmentMeta = (garments || []).find(g => String(g?.name) === it.item_name && normColorKey(g?.color) === normColorKey(it.color));
              await fifoRestore({ name: it.item_name, color: matchColor(it.color), category: garmentMeta?.category, size: it.size, quantity: qty });
            }
          } catch (err) {
            console.error('Stock restore failed for', it.item_name, err);
          }
        }
        continue;
      }
      // Legacy records (created before reservation tracking) have no `reserved`
      // field — fall back to the requested quantity for those.
      const qty = parseInt(it.reserved != null ? it.reserved : it.quantity) || 0;
      if (qty <= 0) continue;
      try {
        // No batch was recorded, so return it to the batch the batch tracker counts it under.
        const origin = preOrderOriginGarment(garments, it);
        if (origin) {
          await axios.patch(`${API_BASE}garments/${origin.id}/update_stock/`, { size: it.size, change: qty, is_sale: false });
        } else {
          const garmentMeta = (garments || []).find(g => String(g?.name) === it.item_name && normColorKey(g?.color) === normColorKey(it.color));
          await fifoRestore({
            name: it.item_name, color: matchColor(it.color), category: garmentMeta?.category,
            size: it.size, quantity: qty
          });
        }
      } catch (err) {
        console.error('Stock restore failed for', it.item_name, err);
      }
    }
  };

  // A style that only comes in one colour uses that colour when none is given, so its stock can be found.
  const resolvePreOrderColor = (it) => {
    if (normColorKey(it?.color) !== '') return it.color;
    const variants = styleVariants(it?.item_name);
    return variants.length === 1 ? String(variants[0].color || '') : (it?.color || '');
  };

  // Stock an existing order already holds for one item (what restorePreOrderItems would give back).
  const heldPreOrderQty = (it) => {
    const allocations = parseSafeArray(it?.allocations);
    if (allocations.length > 0) return allocations.reduce((sum, a) => sum + (parseInt(a?.quantity) || 0), 0);
    return parseInt(it?.reserved != null ? it.reserved : it?.quantity) || 0;
  };
  const preOrderStockKey = (name, color, size) => `${normNameKey(name)}|${normColorKey(color)}|${size}`;

  // Pieces available for a style/colour/size, counting stock this order already holds (it is given back on edit).
  const preOrderAvailable = (name, color, size, heldItems = []) => {
    const inStock = parseInt(parseSafeArray(styleVariant(name, color)?.sizes).find(s => s?.size === size)?.quantity) || 0;
    const key = preOrderStockKey(name, color, size);
    const held = (heldItems || []).filter(h => preOrderStockKey(h?.item_name, h?.color, h?.size) === key).reduce((sum, h) => sum + heldPreOrderQty(h), 0);
    return inStock + held;
  };

  // Lines describing every style/colour/size whose requested quantity is more than is available.
  const preOrderShortages = (items, heldItems = []) => {
    const requested = {};
    (items || []).forEach(it => {
      const key = preOrderStockKey(it.item_name, it.color, it.size);
      if (!requested[key]) requested[key] = { it, qty: 0 };
      requested[key].qty += parseInt(it.quantity) || 0;
    });
    return Object.values(requested)
      .map(({ it, qty }) => ({ it, qty, available: preOrderAvailable(it.item_name, it.color, it.size, heldItems) }))
      .filter(r => r.qty > r.available)
      .map(({ it, qty, available }) => `• ${it.item_name}${normColorKey(it.color) ? ` (${it.color})` : ''} size ${displaySize(it.size)}: ${qty} wanted, only ${available} in stock`);
  };

  // After reserving, lines for any item that still got less stock than it asked for.
  const reservationShortfalls = (reservedItems) => (reservedItems || [])
    .filter(it => (parseInt(it.reserved) || 0) < (parseInt(it.quantity) || 0))
    .map(it => `• ${it.item_name} size ${displaySize(it.size)}: ${it.reserved || 0} of ${it.quantity} taken from stock`);

  const buildPreOrderPayload = (form) => {
    const validItems = (form.items || [])
      .filter(it => it.item_name && it.size && parseInt(it.quantity) > 0)
      .map(it => {
        const color = resolvePreOrderColor(it);
        return {
          item_name: it.item_name, size: it.size,
          color: !color || color.trim() === '' ? 'N/A' : color,
          quantity: parseInt(it.quantity) || 1
        };
      });
    if (validItems.length === 0) return null;

    const primary = validItems[0];
    const { discount, total } = preOrderTotals(form);
    return {
      items: validItems,
      customer_name: form.customer_name,
      recipient_name: form.recipient_name || '',
      contact_number: form.contact_number || '',
      address: form.address || '',
      item_name: validItems.length > 1 ? `${primary.item_name} +${validItems.length - 1} more` : primary.item_name,
      size: primary.size,
      color: primary.color,
      // Blank amounts are sent as 0: the server rejects blanks, and a rejected save must not happen after stock is taken.
      price: Number(total.toFixed(2)), discount, promo_code: discount > 0 ? String(form.promo_code || '').trim() : '',
      payment_method: form.payment_method || '',
      payment_split: splitPayload(form.payment_method, form.payment_split),
      down_payment: parseFloat(form.down_payment) || 0,
      is_paid: !!form.is_paid, balance: parseFloat(form.balance) || 0
    };
  };

  const preOrderSplitError = (form) => {
    if (form.payment_method !== SPLIT_PAYMENT) return '';
    const paid = parseFloat(form.down_payment) || 0;
    if (paid <= 0) return 'Enter the down payment before splitting it.';
    if (paid > preOrderTotals(form).total) return 'The down payment is more than the total.';
    return splitPaymentError(form.payment_split, paid);
  };

  const handleCreatePreOrder = async (e) => {
    e.preventDefault();
    const { subtotal: preOrderSubtotal, discount: preOrderDiscount } = preOrderTotals(newPreOrder);
    if (preOrderDiscount > preOrderSubtotal) { alert(`The discount (₱${preOrderDiscount.toFixed(2)}) is more than the price (₱${preOrderSubtotal.toFixed(2)}).`); return; }
    try {
      const splitError = preOrderSplitError(newPreOrder);
      if (splitError) { alert(splitError); return; }
      const draftPayload = buildPreOrderPayload(newPreOrder);
      if (!draftPayload) { alert('Add at least one item (with a style and size) to the pre-order.'); return; }
      const shortages = preOrderShortages(draftPayload.items);
      if (shortages.length > 0) { alert(`Not enough stock for this pre-order:\n\n${shortages.join('\n')}\n\nAdd the stock to a batch first, or lower the quantity.`); return; }

      // Reserve first so the saved order records exactly how much stock it actually holds.
      const reservedItems = await reservePreOrderItems(draftPayload.items);
      const orderPayload = { ...draftPayload, items: reservedItems };
      try {
        await axios.post(`${API_BASE}preorders/`, orderPayload);
      } catch (saveError) {
        // The order was not saved, so give back the stock it just took.
        await restorePreOrderItems(reservedItems);
        await fetchData(true);
        throw saveError;
      }
      const shortfalls = reservationShortfalls(reservedItems);
      if (shortfalls.length > 0) alert(`The pre-order was saved, but some stock could not be taken:\n\n${shortfalls.join('\n')}`);

      setShowPreOrderModal(false);
      setNewPreOrder({ customer_name: '', recipient_name: '', contact_number: '', address: '', items: [emptyPreOrderItem()], price: '', down_payment: '', is_paid: false, balance: '', payment_method: '', ...NO_PROMO });
      showToast("📝 Pre-order added & stock reserved!");
      await fetchData(true);
    } catch (error) {
        alert(`Error creating pre-order:\n${JSON.stringify(error.response?.data || error.message)}`);
    }
  };

  const openEditPreOrderModal = (item) => {
    const items = preOrderItemList(item).map(it => ({
      item_name: it.item_name || '', size: it.size || '',
      color: resolvePreOrderColor({ ...it, color: !it.color || it.color === 'N/A' ? '' : it.color }),
      quantity: it.quantity || 1
    }));
    const savedDiscount = parseFloat(item.discount) || 0;
    setEditPreOrder({
      id: item.originalId || item.id,
      customer_name: item.customer_name || '',
      recipient_name: item.recipient_name || '',
      contact_number: item.contact_number || '',
      address: item.address || '',
      items: items.length > 0 ? items : [emptyPreOrderItem()],
      price: savedDiscount > 0 ? ((parseFloat(item.price) || 0) + savedDiscount).toFixed(2) : (item.price || ''),
      down_payment: item.down_payment || '',
      is_paid: item.is_paid || false,
      balance: item.balance || '',
      payment_method: item.payment_method || '',
      payment_split: parseSafeArray(item.payment_split),
      promo_code: item.promo_code || '',
      discount_type: 'amount',
      discount_value: savedDiscount > 0 ? savedDiscount.toFixed(2) : ''
    });
    setShowEditPreOrderModal(true);
  };

  const handleUpdatePreOrder = async (e) => {
    e.preventDefault();
    if (!editPreOrder.items || editPreOrder.items.length === 0) {
      return alert("Please add at least one style to the pre-order.");
    }
    const { subtotal: preOrderSubtotal, discount: preOrderDiscount } = preOrderTotals(editPreOrder);
    if (preOrderDiscount > preOrderSubtotal) { alert(`The discount (₱${preOrderDiscount.toFixed(2)}) is more than the price (₱${preOrderSubtotal.toFixed(2)}).`); return; }

    try {
      const oldOrder = (preOrders || []).find(o => o?.id === editPreOrder.id);
      const splitError = preOrderSplitError(editPreOrder);
      if (splitError) { alert(splitError); return; }
      const draftPayload = buildPreOrderPayload(editPreOrder);
      if (!draftPayload) { alert('Add at least one item (with a style and size) to the pre-order.'); return; }
      const shortages = preOrderShortages(draftPayload.items, oldOrder ? preOrderItemList(oldOrder) : []);
      if (shortages.length > 0) { alert(`Not enough stock for this pre-order:\n\n${shortages.join('\n')}\n\nAdd the stock to a batch first, or lower the quantity.`); return; }

      let finalItems = draftPayload.items;
      if (oldOrder) {
        // Restore exactly what the old version of this order had actually reserved, then
        // re-reserve for the new item list — simpler and safer than diffing item-by-item.
        await restorePreOrderItems(preOrderItemList(oldOrder));
        finalItems = await reservePreOrderItems(draftPayload.items);
      }

      const orderPayload = { ...draftPayload, items: finalItems };
      try {
        await axios.patch(`${API_BASE}preorders/${editPreOrder.id}/`, orderPayload);
      } catch (saveError) {
        // The edit was not saved: give back the new items' stock and take the old items' stock again,
        // recording what the order now holds so stock and order stay in step.
        if (oldOrder) {
          await restorePreOrderItems(finalItems);
          const retaken = [];
          for (const it of preOrderItemList(oldOrder)) {
            // Take back only what each old item held before (an item that held nothing stays at nothing).
            const held = heldPreOrderQty(it);
            if (held <= 0) { retaken.push({ ...it, reserved: 0, allocations: [] }); continue; }
            const [again] = await reservePreOrderItems([{ ...it, quantity: held }]);
            retaken.push({ ...again, quantity: it.quantity });
          }
          try { await axios.patch(`${API_BASE}preorders/${editPreOrder.id}/`, { items: retaken }); } catch (err) { console.error('Could not record restored pre-order items', err); }
        }
        await fetchData(true);
        throw saveError;
      }
      const shortfalls = reservationShortfalls(finalItems);
      if (shortfalls.length > 0) alert(`The pre-order was saved, but some stock could not be taken:\n\n${shortfalls.join('\n')}`);
      setShowEditPreOrderModal(false);
      showToast("✏️ Pre-order & stocks updated!");
      await fetchData(true);
    } catch (error) {
        alert(`Error updating pre-order:\n${JSON.stringify(error.response?.data || error.message)}`);
    }
  };

  const handleDeletePreOrder = async (id) => {
    if (!window.confirm("Delete this pre-order? This will restore the reserved stock.")) return;
    try {
      const order = (preOrders || []).find(o => o?.id === id);
      if (order) await restorePreOrderItems(preOrderItemList(order));

      await axios.delete(`${API_BASE}preorders/${id}/`);
      showToast("🗑️ Pre-order removed & stock restored.");
      await fetchData(true);
    } catch (error) { alert('Could not delete pre-order.'); }
  };

  // The batch record a sale came from, so a returned sale goes back to that batch only.
  // Uses the exact garment recorded at sale time; falls back to the same name in the same batch.
  // Returns null if that batch no longer exists (stock is never moved into a different batch).
  const findSaleReturnGarment = (log) => {
    const list = garments || [];
    if (log?.garment_id) {
      const exact = list.find(g => g?.id === log.garment_id);
      if (exact) return exact;
    }
    const norm = (v) => String(v || '').trim().toLowerCase();
    if (log?.batch_name) {
      return list.find(g => norm(g?.name) === norm(log.garment_name) && norm(g?.batch_name || 'Uncategorized') === norm(log.batch_name)) || null;
    }
    // Sales recorded before batches were tracked have no batch: fall back to the newest style with that name.
    return list.filter(g => norm(g?.name) === norm(log?.garment_name)).sort((a, b) => b.id - a.id)[0] || null;
  };

  // Deletes sale records and returns their pieces to the batches they came from, in one step on the server.
  const deleteSaleRecords = async (ids) => {
    try {
      const { data } = await axios.post(`${API_BASE}sales/delete/`, { record_ids: ids });
      if (data.kept > 0) alert(`${data.kept} item(s) were kept because their batch no longer exists, so their stock could not be returned.`);
      showToast('🗑️ Sale deleted & stock restored.');
    } catch (error) {
      alert(`Could not delete the sale: ${error.response?.data?.error || error.message}`);
    }
    await fetchData(true);
  };
  const handleDeleteSalesHistory = async (id) => {
    if (!window.confirm("Delete this specific sales record? The sold items will be returned to their batch's stock.")) return;
    await deleteSaleRecords([id]);
  };

  const handleClearAllHistory = async () => {
    if (!window.confirm("Are you sure you want to COMPLETELY clear the Sales History?\n\nThis will delete all recorded regular sales and RETURN the sold items back to your stock.")) return;
    setLoading(true);
    try {
      let kept = 0;
      for (const log of (salesHistory || [])) {
        if (!log) continue;
        const target = findSaleReturnGarment(log);
        if (!target) { kept++; continue; } // its batch is gone: keep the record rather than lose the sale
        await axios.patch(`${API_BASE}garments/${target.id}/update_stock/`, { size: log.size, change: log.quantity_sold, is_sale: false });
        await axios.delete(`${API_BASE}sales/history/${log.id}/`);
      }
      if (kept > 0) alert(`${kept} sale(s) were kept because their batch no longer exists, so their stock could not be returned.`);
      showToast("🗑️ Sales History cleared & stocks returned to their batches!");
      await fetchData(true);
    } catch (error) { alert('Error clearing some records.'); }
    setLoading(false);
  };

  // Opens the Edit Sale screen for a History sale row (one record, or every record of a multi-item sale).
  const openEditSale = (row) => {
    const ids = row.isSaleGroup ? row.logIds : [row.originalId];
    const records = ids.map(id => (salesHistory || []).find(s => s?.id === id)).filter(Boolean);
    if (records.length === 0) return;
    const lines = records.map(r => {
      const garment = (garments || []).find(g => g?.id === r.garment_id);
      // Older records have no garment id: the server finds their batch by name, newest first.
      const origin = garment || (garments || [])
        .filter(g => normNameKey(g?.name) === normNameKey(r.garment_name) && (!r.batch_name || normNameKey(g?.batch_name) === normNameKey(r.batch_name)))
        .sort((a, b) => b.id - a.id)[0];
      const qty = parseInt(r.quantity_sold) || 0;
      const amount = parseFloat(r.amount_sold);
      // Price per piece as sold: what the record brought in plus its share of the discount.
      const unitPrice = !isNaN(amount) && qty ? (amount + (parseFloat(r.discount) || 0)) / qty : (parseFloat(garment?.selling_price) || 0);
      return { id: r.id, name: r.garment_name, color: garment?.color || '', size: r.size, batch_name: r.batch_name || '', garment_id: origin?.id, qty, origQty: qty, unit_price: unitPrice, max: qty + (parseInt(parseSafeArray(garment?.sizes).find(s => s?.size === r.size)?.quantity) || 0) };
    });
    const totalDiscount = records.reduce((sum, r) => sum + (parseFloat(r.discount) || 0), 0);
    setEditSale({
      logIds: ids, lines, add: [],
      payment_method: records.find(r => r.payment_method)?.payment_method || '',
      payment_split: parseSafeArray(records.find(r => r.payment_method)?.payment_split),
      popup: String(records.find(r => r.popup)?.popup || ''),
      note: records.find(r => r.note)?.note || '',
      promo_code: records.find(r => r.promo_code)?.promo_code || '',
      discount_type: 'amount',
      discount_value: totalDiscount > 0 ? totalDiscount.toFixed(2) : ''
    });
  };

  // Sale lines (existing + new) priced for the Edit Sale screen.
  // Existing items change their own batch's stock first, then new items are taken from what is left.
  const editSaleLines = (sale) => [
    ...(sale?.lines || []).map(l => ({ price: l.unit_price, qty: l.qty })),
    ...piecesFromBatches(
      (sale?.add || []).filter(a => a.item_name && a.size && parseInt(a.quantity) > 0),
      (sale?.lines || []).map(l => ({ garmentId: l.garment_id, size: l.size, qty: l.origQty - l.qty }))
    )
  ];

  const handleSaveEditSale = async () => {
    if (!editSale || recordingSale) return;
    const priced = editSaleLines(editSale);
    const { subtotal, discount } = cartTotals(priced.map(l => ({ unit_price: l.price, quantity: l.qty })), editSale);
    if (priced.every(l => l.qty <= 0)) { alert('A sale needs at least one item. Use Delete to remove the whole sale.'); return; }
    if (discount > subtotal) { alert(`The discount (₱${discount.toFixed(2)}) is more than the sale (₱${subtotal.toFixed(2)}).`); return; }
    if (editSale.payment_method === SPLIT_PAYMENT) {
      const splitError = splitPaymentError(editSale.payment_split, subtotal - discount);
      if (splitError) { alert(splitError); return; }
    }
    const incomplete = editSale.add.filter(a => (a.item_name || a.size) && !(a.item_name && a.size && parseInt(a.quantity) > 0));
    if (incomplete.length > 0) { alert('Finish or remove the new item rows (each needs a style, size and quantity).'); return; }
    setRecordingSale(true);
    try {
      await axios.post(`${API_BASE}sales/edit/`, {
        record_ids: editSale.logIds,
        keep: editSale.lines.map(l => ({ id: l.id, quantity: l.qty })),
        add: editSale.add.filter(a => a.item_name && a.size && parseInt(a.quantity) > 0).map(a => {
          const variant = styleVariant(a.item_name, a.color) || styleVariants(a.item_name)[0];
          return { name: variant?.name || a.item_name, color: variant?.color || a.color, category: variant?.category, size: a.size, quantity: parseInt(a.quantity) };
        }),
        discount: discount.toFixed(2),
        promo_code: String(editSale.promo_code || '').trim(),
        payment_method: editSale.payment_method || '',
        payment_split: splitPayload(editSale.payment_method, editSale.payment_split),
        popup: editSale.popup || null,
        note: String(editSale.note || '').trim()
      });
      showToast('✏️ Sale updated & stock adjusted!');
      setEditSale(null);
    } catch (error) {
      const data = error.response?.data;
      if (Array.isArray(data?.shortages)) {
        alert(`Not enough stock, so nothing was changed:\n\n${data.shortages.map(sh => `• ${sh.item}${sh.color ? ` (${sh.color})` : ''} size ${displaySize(sh.size)}: ${sh.requested} more wanted, only ${sh.available} in stock`).join('\n')}`);
      } else {
        alert(`Could not update the sale: ${(data && typeof data === 'object' ? (data.error || data.detail) : null) || error.message}`);
      }
    } finally {
      setRecordingSale(false);
      await fetchData(true);
    }
  };

  // A multi-item sale's status is kept the same on every one of its records.
  const handleUpdateSaleGroupStatus = async (logIds, newStatus) => {
    setSalesHistory(prev => (prev || []).map(s => logIds.includes(s?.id) ? { ...s, status: newStatus } : s));
    try {
      // One request for the whole sale, so it is one change (and one activity log entry).
      await axios.post(`${API_BASE}sales/status/`, { record_ids: logIds, status: newStatus });
      showToast(`📦 Sale marked as ${newStatus}!`);
    } catch (error) {
      alert(`Could not save the status for every item.\n\n${JSON.stringify(error.response?.data || error.message)}`);
    }
    await fetchData(true);
  };

  // Deletes a whole multi-item sale, returning each item to the batch it was sold from.
  const handleDeleteSaleGroup = async (logIds) => {
    if (!window.confirm(`Delete this whole sale (${logIds.length} records)? Every item will be returned to its batch's stock.`)) return;
    await deleteSaleRecords(logIds);
  };

  const handleUpdateFulfillmentStatus = async (isPreOrder, originalId, newStatus) => {
    if (isPreOrder) { setPreOrders(prev => (prev || []).map(p => p?.id === originalId ? { ...p, status: newStatus } : p)); } 
    else { setSalesHistory(prev => (prev || []).map(s => s?.id === originalId ? { ...s, status: newStatus } : s)); }
    try {
      if (isPreOrder) await axios.patch(`${API_BASE}preorders/${originalId}/`, { status: newStatus });
      else await axios.post(`${API_BASE}sales/status/`, { record_ids: [originalId], status: newStatus });
      showToast(`📦 Order marked as ${newStatus}!`);
      await fetchData(true);
    } catch (error) {
      alert(`Django Backend Error: Could not save status.\n\n${JSON.stringify(error.response?.data || error.message)}`);
      await fetchData(true);
    }
  };

  // Archived items stay in `garments` (history, returns, batch reports) but are not shown, picked or sold.
  const activeGarments = (garments || []).filter(g => g && !g.archived);
  const archivedGarments = (garments || []).filter(g => g?.archived);
  // For sale: not archived and not in a hidden batch (hidden batches stay in the Batch Tracker only).
  const sellableGarments = activeGarments.filter(g => !g.batch_hidden);
  const mergedGarmentsList = mergeGarments(sellableGarments);

  const categories = ['All', ...new Set((mergedGarmentsList || []).map(g => String(g?.category || 'Uncategorized')))];

  // Every sale and every pre-order is listed, even when a customer buys the same style and size again.
  const localSalesHistory = Array.isArray(salesHistory) ? salesHistory : [];

  const mappedPreOrders = (preOrders || []).filter(o => o).map(order => {
    const safeItems = order.items && order.items.length > 0
      ? order.items
      : [{ item_name: order.item_name, size: order.size }];

    return {
      id: `preorder-${order?.id}`, originalId: order?.id, isPreOrder: true, 
      date: order?.order_date ? String(order.order_date) : '', created_at: order?.created_at || null, 
      itemsArray: safeItems,
      name: safeItems.map(i => i.item_name).join(', '),
      size: safeItems.map(i => i.size).join(', '),
      customer_name: order?.customer_name ? String(order.customer_name) : 'Unnamed',
      recipient_name: order?.recipient_name ? String(order.recipient_name) : '',
      contact_number: order?.contact_number ? String(order.contact_number) : '',
      address: order?.address ? String(order.address) : '',
      qty: safeItems.length, 
      price: parseFloat(order?.price) || 0,
      discount: parseFloat(order?.discount) || 0,
      promo_code: order?.promo_code ? String(order.promo_code) : '',
      payment_method: order?.payment_method ? String(order.payment_method) : '',
      payment_split: parseSafeArray(order?.payment_split),
      down_payment: parseFloat(order?.down_payment) || 0,
      earned: (parseFloat(order?.price) || 0) - (parseFloat(order?.balance) || 0),
      balance: parseFloat(order?.balance) || 0,
      is_paid: order?.is_paid || false,
      status: order?.status ? String(order.status) : 'Pending'
    };
  });

  const mappedSales = localSalesHistory.filter(s => s).map(log => {
    const matchedGarment = (garments || []).find(g => String(g?.name) === String(log?.garment_name));
    const sellingPrice = matchedGarment ? parseFloat(matchedGarment.selling_price) : 0;
    const qty = parseFloat(log?.quantity_sold) || 0;
    // Sales store what they brought in (after any promo discount); older sales fall back to the selling price.
    const storedAmount = parseFloat(log?.amount_sold);
    const amountCollected = !isNaN(storedAmount) ? storedAmount
      : sellingPrice > 0 ? (sellingPrice * qty) : (parseFloat(log?.profit_earned) || 0);

    return {
      id: `sale-${log?.id}`, originalId: log?.id, isPreOrder: false, date: log?.sold_at ? String(log.sold_at) : '', created_at: log?.created_at || null,
      itemsArray: [],
      name: log?.garment_name ? String(log.garment_name) : '',
      customer_name: '',
      recipient_name: '',
      contact_number: '',
      address: '',
      item_name: log?.garment_name ? String(log.garment_name) : '', // Ensure item_name is assigned
      size: log?.size ? String(log.size) : '',
      qty: qty,
      earned: amountCollected,
      status: log?.status ? String(log.status) : 'Pending',
      batch_name: log?.batch_name ? String(log.batch_name) : '',
      discount: parseFloat(log?.discount) || 0,
      promo_code: log?.promo_code ? String(log.promo_code) : '',
      sale_group: log?.sale_group ? String(log.sale_group) : '',
      payment_method: log?.payment_method ? String(log.payment_method) : '',
      payment_split: parseSafeArray(log?.payment_split),
      popup: log?.popup || null,
      note: log?.note ? String(log.note) : '',
      garment_id: log?.garment_id || null
    };
  });

  // History lists a multi-item sale (records sharing a sale_group) as one row.
  const groupedSaleRows = [];
  const saleGroupRows = {};
  mappedSales.forEach(row => {
    if (!row.sale_group) { groupedSaleRows.push(row); return; }
    const existing = saleGroupRows[row.sale_group];
    if (!existing) {
      saleGroupRows[row.sale_group] = { ...row, id: `salegroup-${row.sale_group}`, isSaleGroup: true, logIds: [row.originalId], lines: [row] };
      groupedSaleRows.push(saleGroupRows[row.sale_group]);
    } else {
      existing.logIds.push(row.originalId);
      existing.lines.push(row);
      existing.qty += row.qty;
      existing.earned += row.earned;
      existing.discount += row.discount;
    }
  });

  const unifiedHistory = [...mappedSales, ...mappedPreOrders].sort((a, b) => {
    const timeA = new Date(a?.date || 0).getTime();
    const timeB = new Date(b?.date || 0).getTime();
    return (isNaN(timeB) ? 0 : timeB) - (isNaN(timeA) ? 0 : timeA);
  });

  let analyticsSales = unifiedHistory;
  let analyticsExpenses = expenses || [];

  if (analyticsFilterBatch !== 'All') {
    const validGarmentNames = garments
      .filter(g => String(g?.batch_name) === analyticsFilterBatch)
      .map(g => String(g?.name));

    analyticsSales = unifiedHistory.filter(log => {
      // Exact batch attribution when available (completed sales carry the batch
      // they were actually deducted from); otherwise fall back to matching by
      // product name(s) — used for pre-orders (which may hold several styles) and
      // any pre-batch-tracking record.
      if (log?.batch_name) return log.batch_name === analyticsFilterBatch;
      if (log.isPreOrder && log.itemsArray && log.itemsArray.length > 0) {
        return log.itemsArray.some(it => validGarmentNames.includes(it.item_name));
      }
      return validGarmentNames.includes(log.name);
    });

    analyticsExpenses = (expenses || []).filter(e => {
      if (e?.batch_name) return e.batch_name === analyticsFilterBatch;
      const expenseTitle = String(e?.title || '').toLowerCase();
      const batchTitle = analyticsFilterBatch.toLowerCase();
      return expenseTitle.includes(batchTitle);
    });
  }

  const totalGrossSalesProfit = analyticsSales.reduce((sum, log) => sum + (parseFloat(log?.earned) || 0), 0);
  const totalBatchExpenses = analyticsExpenses.reduce((sum, item) => sum + (parseFloat(item?.amount) || 0), 0);
  const actualNetProfit = totalGrossSalesProfit - totalBatchExpenses;

  const historyTotalEarned = unifiedHistory.reduce((sum, log) => sum + (parseFloat(log?.earned) || 0), 0);
  const historyTotalPieces = unifiedHistory.reduce((sum, log) => sum + (parseFloat(log?.qty) || 0), 0);

  // Newest first. Within a day, records with a time come before older ones without.
  const historyRows = [...groupedSaleRows, ...mappedPreOrders].sort((a, b) => {
    const timeA = new Date(a?.date || 0).getTime();
    const timeB = new Date(b?.date || 0).getTime();
    return (isNaN(timeB) ? 0 : timeB) - (isNaN(timeA) ? 0 : timeA)
      || new Date(b?.created_at || 0).getTime() - new Date(a?.created_at || 0).getTime();
  });

  const popupName = (id) => (id ? popups.find(p => p.id === id)?.name || '' : '');
  // Sold At at checkout offers pop-ups from the last two weeks on, today's first in line.
  const twoWeeksAgo = (() => { const d = new Date(); d.setDate(d.getDate() - 14); return d.toLocaleDateString('en-CA'); })();
  const checkoutPopups = popups.filter(p => popupLastDay(p) >= twoWeeksAgo).sort((a, b) => a.date.localeCompare(b.date));

  // Each Sales History row as the Sales Report reads it.
  const reportTransactions = () => historyRows.map(row => ({
    id: row.id,
    type: row.isPreOrder ? 'Pre-Order' : 'Sale',
    date: row.date,
    // When it was recorded, in Philippine time; empty for records from before times were saved.
    time: row.created_at ? new Date(row.created_at).toLocaleTimeString('en-PH', { timeZone: 'Asia/Manila', hour: 'numeric', minute: '2-digit' }) : '',
    customer: row.customer_name,
    items: row.isPreOrder
      ? row.itemsArray.map(it => ({ name: String(it.item_name || ''), color: resolvePreOrderColor(it) === 'N/A' ? '' : String(resolvePreOrderColor(it) || ''), size: displaySize(it.size), qty: parseInt(it.quantity) || 1 }))
      : (row.lines || [row]).map(line => {
          const garment = (garments || []).find(g => g?.id === line.garment_id);
          return { name: line.name, color: String(garment?.color || resolvePreOrderColor({ item_name: line.name }) || ''), size: displaySize(line.size), qty: line.qty };
        }),
    collected: row.earned,
    orderValue: row.isPreOrder ? row.price : row.earned,
    discount: row.discount,
    promoCode: row.promo_code,
    balance: row.isPreOrder ? row.balance : 0,
    paymentMethod: paymentLabel(row.payment_method, row.payment_split),
    paymentSplit: row.payment_split,
    soldAt: row.isPreOrder ? '' : popupName(row.popup),
    note: row.isPreOrder ? '' : row.note || '',
    status: row.status,
  }));

  const filteredUnifiedHistory = historyRows.filter(log => {
    if (!log) return false;
    const matchDate = historyFilterDate ? log.date === historyFilterDate : true;
    const matchStatus = historyFilterStatus === 'All' ? true : (log.status || 'Pending') === historyFilterStatus;
    return matchDate && matchStatus;
  });

  const dailyHistory = unifiedHistory.filter(log => log?.date === selectedDate);
  const dailyStats = { 
    total_pieces_sold: dailyHistory.reduce((sum, log) => sum + (parseFloat(log?.qty) || 0), 0), 
    total_profit_earned: dailyHistory.reduce((sum, log) => sum + (parseFloat(log?.earned) || 0), 0) 
  };

  const totalStoreProfit = (mergedGarmentsList || []).reduce((sum, item) => sum + (parseFloat(item?.total_potential_profit) || 0), 0);
  const totalStorePieces = sellableGarments.reduce((sum, item) => sum + (parseFloat(item?.total_pieces) || 0), 0);

  const isSoldOut = (item) => !(parseInt(item?.total_pieces) > 0);
  const soldOutCount = (mergedGarmentsList || []).filter(isSoldOut).length;

  const filteredGarments = (mergedGarmentsList || [])
    .filter(item => {
      if (!item) return false;
      const searchLower = String(searchQuery || '').toLowerCase();
      const matchesSearch = String(item.name || '').toLowerCase().includes(searchLower) ||
                            String(item.batch_name || '').toLowerCase().includes(searchLower) ||
                            String(item.description || '').toLowerCase().includes(searchLower);
      const matchesCategory = activeCategory === 'All' || (item.category || 'Uncategorized') === activeCategory;
      // A colour matches a size only while it still has that size in stock.
      // With Sold Out on, it's the other way round: colours that have run out of that size.
      // Hide Sold Out leaves out colours with nothing left.
      const soldOut = activeStock === 'Sold Out';
      const matchesSize = activeSize === 'All'
        ? (soldOut ? isSoldOut(item) : activeStock !== 'Hide' || !isSoldOut(item))
        : parseSafeArray(item.sizes).some(s => s?.size === activeSize && (s?.quantity > 0) !== soldOut);
      return matchesSearch && matchesCategory && matchesSize;
    })
    .sort((a, b) => String(a?.name || '').localeCompare(String(b?.name || '')));

  // Gallery shows one card per design; each card lets the admin pick the color variant.
  const galleryDesigns = groupGarmentDesigns(filteredGarments);

  const batchMap = {};
  const batchEntry = (bName) => {
    if (!batchMap[bName]) { batchMap[bName] = { name: bName, pieces_left: 0, value_left: 0, styles_count: 0, pieces_sold: 0, profit_earned: 0, expenses: 0, held_pieces: 0, held_value: 0 }; }
    return batchMap[bName];
  };
  activeGarments.forEach(g => {
    const bName = String(g.batch_name || 'Uncategorized');
    batchEntry(bName);
    batchMap[bName].pieces_left += (parseFloat(g.total_pieces) || 0);
    // Remaining pieces at their full selling price (cost price is not deducted).
    batchMap[bName].value_left += (parseFloat(g.total_pieces) || 0) * latestPriceOf(g, parseFloat(g.selling_price) || 0);
    batchMap[bName].styles_count += 1;
  });
  // Sales are recorded per batch (SaleLog.batch_name), so sold totals come from the sales history.
  (salesHistory || []).forEach(s => {
    if (!s) return;
    const bName = String(s.batch_name || 'Uncategorized');
    batchEntry(bName);
    batchMap[bName].pieces_sold += (parseFloat(s.quantity_sold) || 0);
    // Amount the sale brought in: selling price x quantity. Older sales without a stored amount use the style's current selling price.
    let amount = parseFloat(s.amount_sold);
    if (isNaN(amount)) {
      const style = (garments || []).find(g => String(g?.name || '').trim().toLowerCase() === String(s.garment_name || '').trim().toLowerCase());
      amount = (parseFloat(style?.selling_price) || 0) * (parseFloat(s.quantity_sold) || 0);
    }
    batchMap[bName].profit_earned += amount;
  });
  // Pre-orders take stock without a sales record, so their pieces are counted toward the batch they came from.
  const addBatchSold = (garment, batchName, qty) => {
    // The garment's current batch wins, so a renamed batch keeps its pre-orders.
    const bName = String(garment?.batch_name || batchName || 'Uncategorized');
    batchEntry(bName);
    batchMap[bName].pieces_sold += qty;
    const value = (parseFloat(garment?.selling_price) || 0) * qty;
    batchMap[bName].profit_earned += value;
    return { batch: bName, value };
  };
  // An order's discount comes off its batches, in proportion to the value each one supplied.
  const takeOrderDiscount = (order, supplied, field) => {
    const discount = parseFloat(order?.discount) || 0;
    const gross = supplied.reduce((sum, line) => sum + line.value, 0);
    if (discount > 0 && gross > 0) supplied.forEach(line => { batchMap[line.batch][field] -= discount * line.value / gross; });
  };
  (preOrders || []).forEach(order => {
    const supplied = [];
    preOrderItemList(order).forEach(it => {
      // Only pieces the order actually took from stock count as sold.
      const qty = heldPreOrderQty(it);
      const allocations = parseSafeArray(it?.allocations);
      let counted = 0;
      allocations.forEach(a => {
        const aQty = parseInt(a?.quantity) || 0;
        if (aQty <= 0) return;
        supplied.push(addBatchSold((garments || []).find(g => g?.id === a.garment_id), a.batch_name, aQty));
        counted += aQty;
      });
      // Pieces with no recorded batch (older pre-orders) go to the oldest batch of that
      // style and colour, the same batch a reservation takes from first.
      if (qty > counted) {
        const match = preOrderOriginGarment(garments, it);
        if (match) supplied.push(addBatchSold(match, match.batch_name, qty - counted));
      }
    });
    takeOrderDiscount(order, supplied, 'profit_earned');
  });
  // Pieces held by unconfirmed online orders left "remaining" but aren't sold yet; count them so batch totals stay whole.
  (onlineOrders || []).filter(o => o?.status === 'Awaiting').forEach(o => {
    const supplied = [];
    (o.items || []).forEach(it => (it.allocations || []).forEach(a => {
      const garment = (garments || []).find(g => g?.id === a.garment_id);
      const batch = String(garment?.batch_name || a.batch_name || 'Uncategorized');
      const entry = batchEntry(batch);
      const pieces = parseInt(a.quantity) || 0;
      const value = latestPriceOf(garment, parseFloat(garment?.selling_price) || 0) * pieces;
      entry.held_pieces += pieces;
      entry.held_value += value;
      supplied.push({ batch, value });
    }));
    takeOrderDiscount(o, supplied, 'held_value');
  });
  (expenses || []).forEach(e => {
    if (e?.batch_name && batchMap[e.batch_name]) batchMap[e.batch_name].expenses += (parseFloat(e.amount) || 0);
  });
  Object.values(batchMap).forEach(b => {
    // Potential profit: every piece in the batch (sold + remaining) at its selling price, minus the batch's expenses.
    b.potential_profit = b.profit_earned + b.value_left + b.held_value - b.expenses;
  });

  Object.values(batchMap).forEach(b => {
    b.status = batchStatusOf(b.name);
    b.hidden = (garments || []).some(g => String(g?.batch_name || 'Uncategorized') === b.name && g?.batch_hidden);
  });
  // A batch whose items are all archived is listed under Archived Items instead.
  const archivedOnlyBatches = new Set(archivedGarments.map(g => String(g.batch_name || 'Uncategorized'))
    .filter(b => !activeGarments.some(g => String(g.batch_name || 'Uncategorized') === b)));
  const batchItemsAll = selectedBatch ? activeGarments.filter(g => String(g.batch_name || 'Uncategorized') === String(selectedBatch)) : [];
  const batchItemCategories = ['All', ...new Set(batchItemsAll.map(g => String(g.category || 'Uncategorized')))];
  const itemSorts = {
    name: (a, b) => String(a?.name || '').localeCompare(String(b?.name || '')),
    pieces: (a, b) => (parseInt(b?.total_pieces) || 0) - (parseInt(a?.total_pieces) || 0),
    priceHigh: (a, b) => (parseFloat(b?.selling_price) || 0) - (parseFloat(a?.selling_price) || 0),
    priceLow: (a, b) => (parseFloat(a?.selling_price) || 0) - (parseFloat(b?.selling_price) || 0),
  };
  const batchItems = batchItemsAll
    .filter(g => {
      const q = itemFilter.search.trim().toLowerCase();
      return !q || [g.name, g.color, g.category, g.description].some(v => String(v || '').toLowerCase().includes(q));
    })
    .filter(g => itemFilter.category === 'All' || String(g.category || 'Uncategorized') === itemFilter.category)
    // With a size picked, In Stock / Sold Out look at that size only.
    .filter(g => {
      const qty = (size) => parseSafeArray(g.sizes).filter(sz => size === 'All' || sz?.size === size).reduce((n, sz) => n + (parseInt(sz?.quantity) || 0), 0);
      const left = qty(itemFilter.size);
      if (itemFilter.stock === 'In Stock') return left > 0;
      if (itemFilter.stock === 'Sold Out') return left === 0;
      return itemFilter.size === 'All' || left > 0;
    })
    .sort(itemSorts[itemFilter.sort] || itemSorts.name);

  const allTrackedBatches = Object.values(batchMap).filter(b => !archivedOnlyBatches.has(b.name));
  // Newest batch: the one whose latest item was added last.
  const batchNewest = (name) => Math.max(0, ...activeGarments.filter(g => String(g.batch_name || 'Uncategorized') === name).map(g => g.id));
  const batchSorts = {
    pieces: (a, b) => parseFloat(b?.pieces_left || 0) - parseFloat(a?.pieces_left || 0),
    newest: (a, b) => batchNewest(b.name) - batchNewest(a.name),
    name: (a, b) => a.name.localeCompare(b.name),
  };
  const batchTrackerData = allTrackedBatches
    .filter(b => !batchFilter.search.trim() || b.name.toLowerCase().includes(batchFilter.search.trim().toLowerCase()))
    .filter(b => batchFilter.status === 'All' || b.status === batchFilter.status)
    .filter(b => batchFilter.visibility === 'All' || (batchFilter.visibility === 'Hidden') === !!b.hidden)
    .filter(b => batchFilter.stock === 'All' || (batchFilter.stock === 'Sold Out') === !(b.pieces_left > 0))
    .sort(batchSorts[batchFilter.sort] || batchSorts.pieces);

  const preOrderStyleNames = uniqueByName((mergedGarmentsList || []).map(g => g?.name));
  const uniqueGarmentNames = uniqueByName((garments || []).map(g => g?.name));

  if (errorMessage) {
    return (
      <div className="min-h-screen bg-rose-50 flex flex-col items-center justify-center p-6 text-center font-sans">
        <span className="text-6xl mb-4">🌸</span>
        <h2 className="text-2xl font-bold text-rose-800 mb-2">Connection Error</h2>
        <p className="text-rose-600 max-w-md mb-6">{String(errorMessage)}</p>
        <button onClick={() => window.location.reload()} className="bg-pink-600 hover:bg-pink-700 text-white font-bold px-6 py-2.5 rounded-xl shadow">Retry Connection</button>
      </div>
    );
  }

  if (loading || !role) return <div className="p-8 text-center text-lg font-semibold text-stone-600 bg-[#f9f6f0] min-h-screen flex items-center justify-center font-sans">🌸 Loading Fleurette Collection...</div>;

  return (
    <div className="min-h-screen bg-[#f9f6f0] text-stone-800 flex flex-col md:flex-row relative font-sans">
      
      {saleCart.length > 0 && !showCheckout && (
        <button type="button" onClick={startCheckout} className="fixed bottom-6 right-6 z-40 bg-pink-600 hover:bg-pink-700 text-white font-black px-5 py-3.5 rounded-2xl shadow-2xl shadow-pink-600/40 flex items-center gap-2 transition active:scale-95">
          <span>🛍️</span> Cart
          <span className="bg-white text-pink-600 text-xs font-black rounded-full min-w-6 h-6 px-1.5 flex items-center justify-center">{cartPieces}</span>
        </button>
      )}

      {showCheckout && (() => {
        const { subtotal, discount, total } = cartTotals(cartPieceLines(saleCart), checkoutPromo);
        return (
          <div className="fixed inset-0 bg-stone-900/60 backdrop-blur-sm flex items-center justify-center p-4 z-50" onClick={() => setShowCheckout(false)}>
            <div className="bg-white rounded-3xl shadow-2xl w-full max-w-lg max-h-[90vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
              <div className="flex justify-between items-center p-6 pb-4 border-b border-stone-100">
                <div>
                  <h2 className="text-xl font-black text-stone-900">🛍️ Cart</h2>
                  <p className="text-stone-500 text-xs mt-0.5">Everything in the cart is recorded together as one sale.</p>
                </div>
                <button onClick={() => setShowCheckout(false)} className="text-stone-400 hover:text-stone-600 font-bold text-xl">&times;</button>
              </div>

              <div className="p-6 pt-4 overflow-y-auto flex-1 space-y-5">
                {saleCart.length === 0 ? (
                  <p className="text-center text-stone-400 font-bold py-6">Your cart is empty. Open a product and press "Add to Cart".</p>
                ) : (
                  <div className="space-y-2">
                    {pricedCart(saleCart).map(line => (
                      <div key={line.key} className="flex items-center gap-3 bg-[#f9f6f0] border border-stone-200 rounded-xl p-2.5">
                        <div className="w-12 h-12 rounded-lg bg-[#f2ece4] overflow-hidden shrink-0 flex items-center justify-center">
                          {line.image ? <img src={line.image} alt={line.name} className="w-full h-full object-cover" /> : <span className="text-xl">👗</span>}
                        </div>
                        <div className="flex-1 min-w-0">
                          <span className="block font-black text-sm text-stone-900 truncate">{line.name}</span>
                          <span className="block text-[11px] font-bold text-stone-500">
                            {normColorKey(line.color) ? `${line.color} · ` : ''}Size {displaySize(line.size)}{line.batch_name ? ` · Batch ${line.batch_name}` : ''} · {line.pieces.length > 1 ? line.pieces.map(p => `${p.qty} × ₱${p.price.toFixed(2)}`).join(' + ') : `₱${(line.pieces[0]?.price ?? line.unit_price).toFixed(2)}`}
                          </span>
                        </div>
                        <div className="flex items-center border border-stone-300 rounded-lg bg-white shrink-0">
                          <button type="button" onClick={() => changeCartQuantity(line.key, line.quantity - 1)} className="w-7 h-8 font-black text-stone-600 hover:text-stone-900">-</button>
                          <span className="w-6 text-center font-black text-sm">{line.quantity}</span>
                          <button type="button" onClick={() => changeCartQuantity(line.key, line.quantity + 1)} disabled={line.quantity >= line.max} className="w-7 h-8 font-black text-stone-600 hover:text-stone-900 disabled:text-stone-300">+</button>
                        </div>
                        <span className="w-20 text-right font-black text-sm text-stone-900 shrink-0">₱{line.pieces.reduce((sum, p) => sum + p.price * p.qty, 0).toFixed(2)}</span>
                        <button type="button" onClick={() => removeFromCart(line.key)} className="text-rose-500 hover:text-rose-700 font-black text-lg px-1" title="Remove from cart">&times;</button>
                      </div>
                    ))}
                  </div>
                )}

                <div>
                  <label className="block text-xs font-extrabold text-stone-500 uppercase mb-2">Sold At</label>
                  <PopupSelect value={checkoutPopup} onChange={setCheckoutPopup} popups={checkoutPopups} />
                </div>

                <div>
                  <label className="block text-xs font-extrabold text-stone-500 uppercase mb-2">Mode of Payment</label>
                  <PaymentMethodSelect value={checkoutPayment} onChange={setCheckoutPayment} />
                  {checkoutPayment === SPLIT_PAYMENT && <SplitPaymentFields value={checkoutSplit} total={Math.max(0, total)} totalLabel="sale total" onChange={setCheckoutSplit} />}
                </div>

                <div>
                  <label className="block text-xs font-extrabold text-stone-500 uppercase mb-2">
                    Promo Code / Voucher <span className="normal-case font-bold text-stone-400">(optional, for the whole sale)</span>
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text" placeholder="Code (e.g. FLEUR50)"
                      value={checkoutPromo.promo_code}
                      onChange={(e) => setCheckoutPromo({ ...checkoutPromo, promo_code: e.target.value.toUpperCase() })}
                      className="flex-1 min-w-0 border border-stone-300 rounded-xl px-3 py-2 text-sm font-bold uppercase bg-[#f9f6f0] focus:outline-none focus:ring-2 focus:ring-pink-500"
                    />
                    <input
                      type="number" min="0" step="0.01" placeholder="0"
                      value={checkoutPromo.discount_value}
                      onChange={(e) => setCheckoutPromo({ ...checkoutPromo, discount_value: e.target.value })}
                      className="w-24 border border-stone-300 rounded-xl px-3 py-2 text-sm font-black text-right bg-[#f9f6f0] focus:outline-none focus:ring-2 focus:ring-pink-500"
                      title="Discount for the whole sale"
                    />
                    <div className="flex bg-[#f2ece4] p-1 rounded-xl shrink-0">
                      {[['amount', '₱'], ['percent', '%']].map(([type, label]) => (
                        <button
                          key={`disc-type-${type}`} type="button"
                          onClick={() => setCheckoutPromo({ ...checkoutPromo, discount_type: type })}
                          className={`w-9 rounded-lg text-sm font-black transition ${checkoutPromo.discount_type === type ? 'bg-white text-pink-600 shadow-sm' : 'text-stone-500 hover:text-stone-800'}`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-extrabold text-stone-500 uppercase mb-2">Note <span className="normal-case font-bold text-stone-400">(optional)</span></label>
                  <textarea aria-label="Sale note" rows={2} maxLength={500} placeholder="e.g. Reserved for pickup on Friday" value={checkoutNote} onChange={(e) => setCheckoutNote(e.target.value)} className="w-full border border-stone-300 rounded-xl px-3 py-2 text-sm font-bold text-stone-800 bg-[#f9f6f0] focus:outline-none focus:ring-2 focus:ring-pink-500" />
                </div>

                <div className="bg-[#f9f6f0] border border-stone-200 rounded-xl px-4 py-3 text-xs font-bold text-stone-600 space-y-1">
                  <div className="flex justify-between"><span>Subtotal ({cartPieces} pc{cartPieces === 1 ? '' : 's'})</span><span>₱{subtotal.toFixed(2)}</span></div>
                  {discount > 0 && (
                    <div className="flex justify-between text-pink-700">
                      <span>Discount{checkoutPromo.promo_code ? ` (${checkoutPromo.promo_code})` : ''}</span><span>-₱{discount.toFixed(2)}</span>
                    </div>
                  )}
                  <div className={`flex justify-between pt-1 border-t border-stone-200 text-sm font-black ${discount > subtotal ? 'text-rose-600' : 'text-stone-900'}`}>
                    <span>{discount > subtotal ? 'Discount is more than the sale' : 'Total to record'}</span><span>₱{Math.max(0, total).toFixed(2)}</span>
                  </div>
                </div>
              </div>

              <div className="flex justify-between items-center gap-3 p-6 pt-4 border-t border-stone-100">
                <button type="button" onClick={() => { if (window.confirm('Remove every item from the cart?')) { setSaleCart([]); setShowCheckout(false); } }} disabled={saleCart.length === 0} className="text-xs font-extrabold text-stone-500 hover:text-rose-600 disabled:opacity-40 transition">Clear cart</button>
                <div className="flex gap-2">
                  <button type="button" onClick={() => setShowCheckout(false)} className="px-4 py-2.5 rounded-xl text-sm font-bold text-stone-600 hover:bg-stone-100">Add more items</button>
                  <button type="button" onClick={handleRecordCartSale} disabled={saleCart.length === 0 || recordingSale || discount > subtotal} className="bg-pink-500 hover:bg-pink-600 disabled:opacity-50 text-white font-black px-5 py-2.5 rounded-xl shadow-lg shadow-pink-500/30 text-sm transition active:scale-95">
                    {recordingSale ? 'Recording…' : '🌸 Record Sale'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {editSale && (() => {
        const priced = editSaleLines(editSale);
        const { subtotal, discount, total } = cartTotals(priced.map(l => ({ unit_price: l.price, quantity: l.qty })), editSale);
        const pieces = priced.reduce((sum, l) => sum + l.qty, 0);
        const setLine = (id, qty) => setEditSale({ ...editSale, lines: editSale.lines.map(l => l.id === id ? { ...l, qty: Math.max(0, Math.min(l.max, qty)) } : l) });
        const setAdd = (idx, field, value) => setEditSale({ ...editSale, add: editSale.add.map((a, i) => i === idx ? changePreOrderItem(a, field, value) : a) });
        return (
          <div className="fixed inset-0 bg-stone-900/60 backdrop-blur-sm flex items-center justify-center p-4 z-50" onClick={() => setEditSale(null)}>
            <div className="bg-white rounded-3xl shadow-2xl w-full max-w-lg max-h-[90vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
              <div className="flex justify-between items-center p-6 pb-4 border-b border-stone-100">
                <div>
                  <h2 className="text-xl font-black text-stone-900">✏️ Edit Sale</h2>
                  <p className="text-stone-500 text-xs mt-0.5">Removed pieces go back to the batch they came from; added pieces are taken from stock.</p>
                </div>
                <button onClick={() => setEditSale(null)} className="text-stone-400 hover:text-stone-600 font-bold text-xl">&times;</button>
              </div>

              <div className="p-6 pt-4 overflow-y-auto flex-1 space-y-5">
                <div className="space-y-2">
                  {editSale.lines.map(line => (
                    <div key={`es-${line.id}`} className={`flex items-center gap-3 border rounded-xl p-2.5 ${line.qty === 0 ? 'bg-rose-50 border-rose-200 opacity-70' : 'bg-[#f9f6f0] border-stone-200'}`}>
                      <div className="flex-1 min-w-0">
                        <span className={`block font-black text-sm truncate ${line.qty === 0 ? 'line-through text-stone-500' : 'text-stone-900'}`}>{line.name}</span>
                        <span className="block text-[11px] font-bold text-stone-500">
                          {normColorKey(line.color) ? `${line.color} · ` : ''}Size {displaySize(line.size)}{line.batch_name ? ` · Batch ${line.batch_name}` : ''} · ₱{line.unit_price.toFixed(2)}
                          {line.qty !== line.origQty && <span className="text-pink-700"> · was {line.origQty}</span>}
                        </span>
                      </div>
                      <div className="flex items-center border border-stone-300 rounded-lg bg-white shrink-0">
                        <button type="button" onClick={() => setLine(line.id, line.qty - 1)} className="w-7 h-8 font-black text-stone-600 hover:text-stone-900">-</button>
                        <span className="w-6 text-center font-black text-sm">{line.qty}</span>
                        <button type="button" onClick={() => setLine(line.id, line.qty + 1)} disabled={line.qty >= line.max} className="w-7 h-8 font-black text-stone-600 hover:text-stone-900 disabled:text-stone-300">+</button>
                      </div>
                      {line.qty > 0 ? (
                        <button type="button" onClick={() => setLine(line.id, 0)} className="text-rose-500 hover:text-rose-700 font-black text-lg px-1" title="Remove from sale">&times;</button>
                      ) : (
                        <button type="button" onClick={() => setLine(line.id, line.origQty)} className="text-[10px] font-black text-stone-500 hover:text-stone-800 px-1 uppercase" title="Keep this item">Undo</button>
                      )}
                    </div>
                  ))}
                </div>

                <div>
                  <div className="flex justify-between items-center mb-2">
                    <label className="block text-xs font-extrabold text-stone-500 uppercase">Add Items</label>
                    <button type="button" onClick={() => setEditSale({ ...editSale, add: [...editSale.add, emptyPreOrderItem()] })} className="text-[10px] font-black text-pink-600 hover:text-pink-700 uppercase">+ Add Item</button>
                  </div>
                  {editSale.add.length === 0 && <p className="text-[11px] font-bold text-stone-400">No new items.</p>}
                  <div className="space-y-2">
                    {editSale.add.map((a, idx) => {
                      const variants = styleVariants(a.item_name);
                      const hasPlain = variants.some(v => normColorKey(v?.color) === '');
                      const colors = variants.map(v => String(v?.color || '')).filter(c => normColorKey(c) !== '');
                      const variant = styleVariant(a.item_name, a.color);
                      return (
                        <div key={`es-add-${idx}`} className="bg-[#f9f6f0] p-3 rounded-xl border border-stone-200 space-y-2">
                          <div className="flex items-center gap-2">
                            <select value={a.item_name} onChange={(e) => setAdd(idx, 'item_name', e.target.value)} className="flex-1 border border-stone-300 rounded-lg p-2 text-sm font-bold focus:ring-2 focus:ring-pink-500 focus:outline-none bg-white">
                              <option value="" disabled>-- Select a Style --</option>
                              {preOrderStyleNames.map(name => <option key={`es-opt-${idx}-${name}`} value={name}>{name}</option>)}
                            </select>
                            <button type="button" onClick={() => setEditSale({ ...editSale, add: editSale.add.filter((_, i) => i !== idx) })} className="text-rose-500 hover:text-rose-700 font-black text-lg leading-none px-1" title="Remove item">&times;</button>
                          </div>
                          <div className="grid grid-cols-3 gap-2">
                            <select value={a.color || ''} onChange={(e) => setAdd(idx, 'color', e.target.value)} disabled={!a.item_name} className="border border-stone-300 rounded-lg p-2 text-xs font-bold focus:ring-2 focus:ring-pink-500 focus:outline-none bg-white">
                              <option value="" disabled={!hasPlain}>{hasPlain ? 'No color' : 'Color'}</option>
                              {colors.map(c => <option key={`es-clr-${idx}-${c}`} value={c}>{c}</option>)}
                            </select>
                            <select value={a.size || ''} onChange={(e) => setAdd(idx, 'size', e.target.value)} disabled={!variant} className="border border-stone-300 rounded-lg p-2 text-xs font-bold focus:ring-2 focus:ring-pink-500 focus:outline-none bg-white">
                              <option value="" disabled>Size</option>
                              {parseSafeArray(variant?.sizes).map(sz => (
                                <option key={`es-sz-${idx}-${sz?.size}`} value={sz?.size} disabled={sz?.quantity <= 0}>{displaySize(sz?.size)} {sz?.quantity <= 0 ? '(Out)' : `(${sz.quantity})`}</option>
                              ))}
                            </select>
                            <input type="number" min="1" value={a.quantity} onChange={(e) => setAdd(idx, 'quantity', e.target.value)} className="border border-stone-300 rounded-lg p-2 text-xs font-bold focus:ring-2 focus:ring-pink-500 focus:outline-none bg-white" />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-extrabold text-stone-500 uppercase mb-2">Sold At</label>
                  <PopupSelect value={editSale.popup} onChange={(popup) => setEditSale({ ...editSale, popup })} popups={[...popups].sort((a, b) => b.date.localeCompare(a.date))} />
                </div>

                <div>
                  <label className="block text-xs font-extrabold text-stone-500 uppercase mb-2">Mode of Payment</label>
                  <PaymentMethodSelect value={editSale.payment_method} onChange={(payment_method) => setEditSale({ ...editSale, payment_method })} />
                  {editSale.payment_method === SPLIT_PAYMENT && <SplitPaymentFields value={editSale.payment_split} total={Math.max(0, total)} totalLabel="sale total" onChange={(payment_split) => setEditSale({ ...editSale, payment_split })} />}
                </div>

                <div>
                  <label className="block text-xs font-extrabold text-stone-500 uppercase mb-2">
                    Promo Code / Voucher <span className="normal-case font-bold text-stone-400">(optional, for the whole sale)</span>
                  </label>
                  <div className="flex gap-2">
                    <input type="text" placeholder="Code (e.g. FLEUR50)" value={editSale.promo_code} onChange={(e) => setEditSale({ ...editSale, promo_code: e.target.value.toUpperCase() })} className="flex-1 min-w-0 border border-stone-300 rounded-xl px-3 py-2 text-sm font-bold uppercase bg-[#f9f6f0] focus:outline-none focus:ring-2 focus:ring-pink-500" />
                    <input type="number" min="0" step="0.01" placeholder="0" value={editSale.discount_value} onChange={(e) => setEditSale({ ...editSale, discount_value: e.target.value })} className="w-24 border border-stone-300 rounded-xl px-3 py-2 text-sm font-black text-right bg-[#f9f6f0] focus:outline-none focus:ring-2 focus:ring-pink-500" />
                    <div className="flex bg-[#f2ece4] p-1 rounded-xl shrink-0">
                      {[['amount', '₱'], ['percent', '%']].map(([type, label]) => (
                        <button key={`es-disc-${type}`} type="button" onClick={() => setEditSale({ ...editSale, discount_type: type })} className={`w-9 rounded-lg text-sm font-black transition ${editSale.discount_type === type ? 'bg-white text-pink-600 shadow-sm' : 'text-stone-500 hover:text-stone-800'}`}>{label}</button>
                      ))}
                    </div>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-extrabold text-stone-500 uppercase mb-2">Note <span className="normal-case font-bold text-stone-400">(optional)</span></label>
                  <textarea aria-label="Sale note" rows={2} maxLength={500} placeholder="e.g. Reserved for pickup on Friday" value={editSale.note} onChange={(e) => setEditSale({ ...editSale, note: e.target.value })} className="w-full border border-stone-300 rounded-xl px-3 py-2 text-sm font-bold text-stone-800 bg-[#f9f6f0] focus:outline-none focus:ring-2 focus:ring-pink-500" />
                </div>

                <div className="bg-[#f9f6f0] border border-stone-200 rounded-xl px-4 py-3 text-xs font-bold text-stone-600 space-y-1">
                  <div className="flex justify-between"><span>Subtotal ({pieces} pc{pieces === 1 ? '' : 's'})</span><span>₱{subtotal.toFixed(2)}</span></div>
                  {discount > 0 && (
                    <div className="flex justify-between text-pink-700"><span>Discount{editSale.promo_code ? ` (${editSale.promo_code})` : ''}</span><span>-₱{discount.toFixed(2)}</span></div>
                  )}
                  <div className={`flex justify-between pt-1 border-t border-stone-200 text-sm font-black ${discount > subtotal ? 'text-rose-600' : 'text-stone-900'}`}>
                    <span>{discount > subtotal ? 'Discount is more than the sale' : 'New total'}</span><span>₱{Math.max(0, total).toFixed(2)}</span>
                  </div>
                </div>
              </div>

              <div className="flex justify-end items-center gap-2 p-6 pt-4 border-t border-stone-100">
                <button type="button" onClick={() => setEditSale(null)} className="px-4 py-2.5 rounded-xl text-sm font-bold text-stone-600 hover:bg-stone-100">Cancel</button>
                <button type="button" onClick={handleSaveEditSale} disabled={recordingSale || discount > subtotal} className="bg-amber-500 hover:bg-amber-600 disabled:opacity-50 text-white font-black px-5 py-2.5 rounded-xl shadow-md text-sm transition active:scale-95">
                  {recordingSale ? 'Saving…' : 'Save Changes'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {zoomedImage && (
        <PhotoViewer photos={zoomedImage.photos} startIndex={zoomedImage.index} onClose={() => setZoomedImage(null)} />
      )}

      {toastMessage && (
        <div className="fixed top-6 left-1/2 -translate-x-1/2 z-50 bg-pink-600 text-white px-6 py-3.5 rounded-2xl shadow-2xl font-black text-sm md:text-base border-2 border-pink-400 flex items-center gap-3 animate-bounce">
          <span>{String(toastMessage)}</span>
          <button onClick={() => setToastMessage(null)} className="text-white/80 hover:text-white font-bold ml-2">✖</button>
        </div>
      )}

      {/* ========================================== */}
      {/* 1. LIGHT KHAKI SIDEBAR                     */}
      {/* ========================================== */}
      <aside className="w-full md:w-64 bg-[#eae4dc] text-stone-900 p-6 md:px-5 md:py-4 flex flex-col justify-between shrink-0 md:h-screen md:overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden md:sticky md:top-0 z-30 shadow-xl border-r border-[#ddd5cc]">
        <div>
          <div className="flex items-center gap-3 mb-4 pb-3 border-b border-[#ddd5cc]">
            <span className="text-3xl">🌸</span>
            <div>
              <h1 className="font-black text-lg tracking-tight leading-none text-stone-900">FLEURETTE</h1>
              <span className="text-[10px] uppercase tracking-widest text-pink-700 font-extrabold">{isStaff ? `Staff · ${username}` : 'Boutique POS'}</span>
            </div>
          </div>

          <p className="text-[11px] font-bold uppercase tracking-wider text-stone-600 mb-2 px-2">Collection Menu</p>
          <div className="space-y-1">
            <button onClick={() => { setActiveTab('inventory'); setSelectedBatch(null); }} className={`w-full text-left px-4 py-1.5 rounded-xl font-bold text-sm transition flex items-center gap-3 ${ activeTab === 'inventory' ? 'bg-pink-600 text-white shadow-lg shadow-pink-950/20 font-extrabold' : 'text-stone-800 hover:bg-[#ded6cc] hover:text-stone-950' }`}>
              <span className="text-lg leading-none">🛍️</span> Product Gallery
            </button>
            <button onClick={() => { setActiveTab('history'); setSelectedBatch(null); }} className={`w-full text-left px-4 py-1.5 rounded-xl font-bold text-sm transition flex items-center gap-3 ${ activeTab === 'history' ? 'bg-pink-600 text-white shadow-lg shadow-pink-950/20 font-extrabold' : 'text-stone-800 hover:bg-[#ded6cc] hover:text-stone-950' }`}>
              <span className="text-lg leading-none">📜</span> Sales History
            </button>
            {!isStaff && (
              <>
            <button onClick={() => { setActiveTab('analytics'); setSelectedBatch(null); }} className={`w-full text-left px-4 py-1.5 rounded-xl font-bold text-sm transition flex items-center gap-3 ${ activeTab === 'analytics' ? 'bg-pink-600 text-white shadow-lg shadow-pink-950/20 font-extrabold' : 'text-stone-800 hover:bg-[#ded6cc] hover:text-stone-950' }`}>
              <span className="text-lg leading-none">📈</span> Net Profit Analytics
            </button>
            <button onClick={() => { setActiveTab('reports'); setSelectedBatch(null); }} className={`w-full text-left px-4 py-1.5 rounded-xl font-bold text-sm transition flex items-center gap-3 ${ activeTab === 'reports' ? 'bg-pink-600 text-white shadow-lg shadow-pink-950/20 font-extrabold' : 'text-stone-800 hover:bg-[#ded6cc] hover:text-stone-950' }`}>
              <span className="text-lg leading-none">📊</span> Sales Report
            </button>
            <button onClick={() => { setActiveTab('onlineorders'); setSelectedBatch(null); }} className={`w-full text-left px-4 py-1.5 rounded-xl font-bold text-sm transition flex items-center gap-3 ${ activeTab === 'onlineorders' ? 'bg-pink-600 text-white shadow-lg shadow-pink-950/20 font-extrabold' : 'text-stone-800 hover:bg-[#ded6cc] hover:text-stone-950' }`}>
              <span className="text-lg leading-none">🛒</span> Online Orders
              {onlineOrders.filter(o => o?.status === 'Awaiting').length > 0 && (
                <span className={`ml-auto text-[11px] font-black rounded-full min-w-5 h-5 px-1.5 flex items-center justify-center ${activeTab === 'onlineorders' ? 'bg-white text-pink-600' : 'bg-pink-600 text-white'}`}>{onlineOrders.filter(o => o?.status === 'Awaiting').length}</span>
              )}
            </button>
            <button onClick={() => { setActiveTab('preorders'); setSelectedBatch(null); }} className={`w-full text-left px-4 py-1.5 rounded-xl font-bold text-sm transition flex items-center gap-3 ${ activeTab === 'preorders' ? 'bg-pink-600 text-white shadow-lg shadow-pink-950/20 font-extrabold' : 'text-stone-800 hover:bg-[#ded6cc] hover:text-stone-950' }`}>
              <span className="text-lg leading-none">📝</span> Custom Pre-Orders
            </button>
            <button onClick={() => { setActiveTab('popups'); setSelectedBatch(null); }} className={`w-full text-left px-4 py-1.5 rounded-xl font-bold text-sm transition flex items-center gap-3 ${ activeTab === 'popups' ? 'bg-pink-600 text-white shadow-lg shadow-pink-950/20 font-extrabold' : 'text-stone-800 hover:bg-[#ded6cc] hover:text-stone-950' }`}>
              <span className="text-lg leading-none">⛺</span> Pop-ups
            </button>
            <button onClick={() => { setActiveTab('batches'); setSelectedBatch(null); }} className={`w-full text-left px-4 py-1.5 rounded-xl font-bold text-sm transition flex items-center gap-3 mt-2 border ${ activeTab === 'batches' ? 'bg-white text-stone-900 shadow-md border-stone-200 font-black' : 'text-stone-700 hover:bg-white hover:shadow-sm border-transparent' }`}>
              <span className="text-lg leading-none">📊</span> Batch Tracker
            </button>
            <button onClick={() => { setActiveTab('archived'); setSelectedBatch(null); }} className={`w-full text-left px-4 py-1.5 rounded-xl font-bold text-sm transition flex items-center gap-3 border ${ activeTab === 'archived' ? 'bg-white text-stone-900 shadow-md border-stone-200 font-black' : 'text-stone-700 hover:bg-white hover:shadow-sm border-transparent' }`}>
              <span className="text-lg leading-none">🗄️</span> Archived Items
              {archivedGarments.length > 0 && <span className="ml-auto text-[11px] font-black text-stone-500">{archivedGarments.length}</span>}
            </button>
            <button onClick={() => { setActiveTab('staff'); setSelectedBatch(null); }} className={`w-full text-left px-4 py-1.5 rounded-xl font-bold text-sm transition flex items-center gap-3 ${ activeTab === 'staff' ? 'bg-pink-600 text-white shadow-lg shadow-pink-950/20 font-extrabold' : 'text-stone-800 hover:bg-[#ded6cc] hover:text-stone-950' }`}>
              <span className="text-lg leading-none">👥</span> Staff &amp; Activity
            </button>
              </>
            )}
          </div>
        </div>

        <div className="pt-3 border-t border-[#ddd5cc] mt-3 flex flex-col gap-1.5">
          {!isStaff && (
            <button onClick={() => openAddBatchWizard('')} className="w-full bg-stone-900 hover:bg-black text-white font-black py-2.5 px-4 rounded-xl shadow-lg transition active:scale-95 flex items-center justify-center gap-2 text-sm">
              <span className="text-lg leading-none">📦</span> Import New Batch
            </button>
          )}
          <div className="flex gap-1.5">
            <button onClick={handleLogout} className="flex-1 bg-[#ded6cc] hover:bg-stone-300 text-stone-700 font-bold py-2 px-3 rounded-xl transition flex items-center justify-center gap-2 text-xs">
              Log Out
            </button>
            {!isStaff && (
              <button onClick={downloadBackup} className="flex-1 bg-white hover:bg-stone-50 border border-stone-300 text-stone-700 font-bold py-2 px-3 rounded-xl transition flex items-center justify-center gap-1.5 text-xs whitespace-nowrap" title="Save all shop data to a file on this computer">
                💾 Backup
              </button>
            )}
          </div>
          {!isStaff && (
            <button onClick={handleFactoryReset} className="w-full mt-1 bg-transparent border-2 border-rose-300 hover:bg-rose-100 hover:border-rose-400 text-rose-600 font-black py-2 px-4 rounded-xl transition flex items-center justify-center gap-2 text-xs">
              <span className="text-sm">🧨</span> Factory Reset
            </button>
          )}
        </div>
      </aside>

      {/* ========================================== */}
      {/* 2. MAIN WORKSPACE                          */}
      {/* ========================================== */}
      <main className="flex-1 p-4 sm:p-6 md:p-8 overflow-y-auto min-w-0">
        
        {/* TAB 1: PRODUCT GALLERY VIEW */}
        {activeTab === 'inventory' && (
          <div className="animate-fade-in max-w-7xl mx-auto">
            <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-6">
              <div>
                <h2 className="text-2xl md:text-3xl font-black text-stone-900 tracking-tight">Fleurette Catalog &amp; Gallery</h2>
                <p className="text-stone-500 text-sm mt-0.5">Click any garment card to open the Boutique Showcase &amp; POS checkout</p>
              </div>
              <div className="flex items-center gap-2 w-full sm:w-auto">
                <div className="relative flex-1 sm:w-64">
                  <span className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-stone-400">🔍</span>
                  <input type="text" placeholder="Search styles..." value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} className="w-full pl-9 pr-8 py-2 bg-white border border-stone-300 rounded-xl text-sm font-bold text-stone-800 shadow-sm focus:outline-none focus:ring-2 focus:ring-pink-500" />
                  {searchQuery && (<button onClick={() => setSearchQuery('')} className="absolute inset-y-0 right-0 pr-2.5 flex items-center text-stone-400 hover:text-stone-600 font-bold text-sm" title="Clear search">✖</button>)}
                </div>
                <FiltersButton
                  groups={[
                    { label: 'Category', value: activeCategory, onChange: setActiveCategory, options: categories.map(cat => [cat, String(cat)]) },
                    { label: 'Size', value: activeSize, onChange: setActiveSize, options: SIZE_FILTER_OPTIONS },
                    { label: 'Stock', value: activeStock, onChange: setActiveStock, options: [['All', 'All'], ['Hide', 'Hide Sold Out'], ['Sold Out', `Sold Out (${soldOutCount})`]] },
                  ]}
                  onClear={() => { setActiveCategory('All'); setActiveSize('All'); setActiveStock('All'); }}
                />
                <span className="bg-[#e6dece] text-stone-800 text-xs font-black px-3.5 py-2 rounded-xl shrink-0 hidden md:inline-block">{galleryDesigns.length} Styles</span>
              </div>
            </div>


            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-8">
              <div className="bg-[#eae4dc] text-stone-900 rounded-3xl p-6 shadow-md border border-[#ddd5cc] relative overflow-hidden flex flex-col justify-between">
                <div className="absolute -right-4 -bottom-6 text-stone-900/10 text-9xl font-black pointer-events-none">₱</div>
                <div>
                  <span className="text-xs text-pink-800 block uppercase font-extrabold tracking-widest mb-1">Total Active Collection</span>
                  <div className="flex items-baseline gap-2 mb-4">
                    <span className="text-3xl sm:text-4xl font-black text-stone-900">{totalStorePieces}</span>
                    <span className="text-stone-700 font-bold text-sm">garments in boutique</span>
                  </div>
                </div>
                {!isStaff && <div className="border-t border-[#ddd5cc] pt-3 flex justify-between items-end">
                  <div>
                    <span className="text-[11px] text-stone-700 block uppercase font-extrabold tracking-widest mb-0.5">Expected Potential Profit</span>
                    <span className="text-2xl font-black text-pink-800">{showProfit ? `₱${totalStoreProfit.toFixed(2)}` : '₱ ••••'}</span>
                  </div>
                  <span className="text-xl">🌸</span>
                </div>}
              </div>

              <div className="bg-gradient-to-br from-pink-900 to-[#52453c] text-white rounded-3xl p-6 shadow-xl border border-pink-800/50 flex flex-col justify-between">
                <div className="flex justify-between items-center border-b border-white/10 pb-2.5 mb-3">
                  <span className="text-xs font-black uppercase tracking-wider text-pink-300 flex items-center gap-1.5"><span>📅</span> Daily Boutique Sales</span>
                  <div className="flex items-center gap-2">
                    {/* Hides the day's sales and every profit figure in the gallery, e.g. while a customer is looking. */}
                    {!isStaff && <button type="button" onClick={toggleProfit} aria-pressed={!showProfit} aria-label={showProfit ? 'Hide sales and profit figures' : 'Show sales and profit figures'} title={showProfit ? 'Hide sales and profit figures' : 'Show sales and profit figures'} className="bg-black/40 hover:bg-black/60 border border-white/20 text-pink-200 hover:text-white rounded-lg p-1.5 transition focus:outline-none focus:ring-2 focus:ring-pink-400">
                      <VisibilityIcon hidden={!showProfit} />
                    </button>}
                    <input type="date" value={selectedDate} onChange={(e) => setSelectedDate(e.target.value)} className="text-xs font-bold bg-black/40 border border-white/20 rounded-lg px-2.5 py-1 text-white focus:outline-none focus:ring-2 focus:ring-pink-400" />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-4 py-1">
                  <div>
                    <span className="text-[11px] text-stone-300 block font-bold uppercase tracking-wider mb-0.5">Pieces Sold Today</span>
                    <span className="text-2xl sm:text-3xl font-black text-white">{showProfit ? dailyStats.total_pieces_sold : '••'} <span className="text-xs font-normal text-stone-300">sold</span></span>
                  </div>
                  <div className="border-l border-white/10 pl-4">
                    <span className="text-[11px] text-pink-300 block font-bold uppercase tracking-wider mb-0.5">Revenue Earned Today</span>
                    <span className="text-2xl sm:text-3xl font-black text-pink-400">{showProfit ? `₱${dailyStats.total_profit_earned.toFixed(2)}` : '₱ ••••'}</span>
                  </div>
                </div>
              </div>
            </div>

            {filteredGarments.length === 0 ? (
              <div className="bg-white rounded-3xl p-12 text-center border-2 border-dashed border-stone-200 max-w-xl mx-auto my-12 shadow-sm">
                <span className="text-5xl block mb-3">🌸</span>
                <h3 className="text-lg font-bold text-stone-800 mb-1">{activeStock === 'Sold Out' ? 'Nothing Sold Out' : 'No Styles Found'}</h3>
                <p className="text-stone-500 text-sm mb-6">{activeStock === 'Sold Out' ? 'No style matching these filters has run out of stock.' : "We couldn't find any Fleurette style matching your search."}</p>
                <button onClick={() => { setSearchQuery(''); setActiveCategory('All'); setActiveSize('All'); setActiveStock('All'); }} className="bg-pink-600 hover:bg-pink-700 text-white font-bold px-6 py-2.5 rounded-xl shadow transition">Clear Search</button>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-6">
                {galleryDesigns.map((design) => (
                  <DesignCard key={`adm-design-${design.key}`} design={design} showProfit={showProfit} onOpen={(variant) => openProductModal(variant, 'sell')} />
                ))}
              </div>
            )}
          </div>
        )}

        {/* TAB 5: BATCH TRACKER VIEW */}
        {activeTab === 'batches' && (
          <div className="animate-fade-in max-w-7xl mx-auto">
            
            {selectedBatch ? (
              <div className="animate-fade-in">
                <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-6 pb-4 border-b border-stone-200">
                  <div>
                    <button onClick={() => setSelectedBatch(null)} className="text-pink-700 hover:text-pink-900 font-black text-sm mb-1.5 flex items-center gap-2 transition">
                      <span>⬅</span> Back to All Batches
                    </button>
                    <h2 className="text-2xl md:text-3xl font-black text-stone-900 tracking-tight">Batch: {String(selectedBatch)}</h2>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button onClick={() => openAddBatchWizard(selectedBatch)} className="bg-emerald-500 hover:bg-emerald-600 text-white font-extrabold px-4 py-2 rounded-xl text-xs shadow transition flex items-center gap-1.5">
                      <span>➕</span> Add New Styles
                    </button>
                    <button onClick={() => openRenameBatchModal(selectedBatch)} className="bg-amber-500 hover:bg-amber-600 text-white font-extrabold px-4 py-2 rounded-xl text-xs shadow transition flex items-center gap-1.5">
                      <span>✏️</span> Rename Batch
                    </button>
                    <button onClick={() => archiveBatch(selectedBatch)} className="bg-stone-100 hover:bg-stone-200 text-stone-700 border border-stone-300 font-extrabold px-4 py-2 rounded-xl text-xs transition flex items-center gap-1.5">
                      <span>🗄️</span> Archive Batch
                    </button>
                    <button onClick={() => handleDeleteBatch(selectedBatch)} className="bg-rose-50 hover:bg-rose-100 text-rose-600 border border-rose-200 font-extrabold px-4 py-2 rounded-xl text-xs transition flex items-center gap-1.5">
                      <span>🗑️</span> Delete Entire Batch
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 mb-6">
                  <div className="relative flex-1 min-w-[180px] sm:max-w-xs">
                    <span className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-stone-400">🔍</span>
                    <input type="text" placeholder="Search this batch..." value={itemFilter.search} onChange={(e) => setItemFilter({ ...itemFilter, search: e.target.value })} className="w-full pl-9 pr-3 py-2 bg-white border border-stone-300 rounded-xl text-sm font-bold text-stone-800 shadow-sm focus:outline-none focus:ring-2 focus:ring-pink-500" />
                  </div>
                  <FiltersButton
                    groups={[
                      { label: 'Category', value: itemFilter.category, onChange: (category) => setItemFilter(f => ({ ...f, category })), options: batchItemCategories.map(c => [c, c]) },
                      { label: 'Size', value: itemFilter.size, onChange: (size) => setItemFilter(f => ({ ...f, size })), options: SIZE_FILTER_OPTIONS },
                      { label: 'Stock', value: itemFilter.stock, onChange: (stock) => setItemFilter(f => ({ ...f, stock })), options: [['All', 'All'], ['In Stock', 'In stock'], ['Sold Out', 'Sold out']] },
                    ]}
                    onClear={() => setItemFilter(f => ({ ...f, category: 'All', size: 'All', stock: 'All' }))}
                  />
                  <select aria-label="Sort items" value={itemFilter.sort} onChange={(e) => setItemFilter({ ...itemFilter, sort: e.target.value })} className="bg-white border border-stone-300 rounded-xl px-3 py-2 text-sm font-bold text-stone-800 shadow-sm focus:outline-none focus:ring-2 focus:ring-pink-500">
                    <option value="name">A–Z</option>
                    <option value="pieces">Most pieces left</option>
                    <option value="priceHigh">Price: high to low</option>
                    <option value="priceLow">Price: low to high</option>
                  </select>
                  <span className="text-xs font-black text-stone-500">{batchItems.length} of {batchItemsAll.length} items</span>
                </div>

                {batchItems.length === 0 && batchItemsAll.length > 0 && (
                  <div className="bg-white rounded-3xl p-10 text-center border-2 border-dashed border-stone-200 max-w-xl mx-auto my-8 shadow-sm">
                    <h3 className="text-lg font-bold text-stone-800 mb-1">No Items Match</h3>
                    <p className="text-stone-500 text-sm mb-5">No item in this batch matches this search and these filters.</p>
                    <button type="button" onClick={() => setItemFilter(f => ({ ...{ search: '', category: 'All', size: 'All', stock: 'All', sort: 'name' }, sort: f.sort }))} className="bg-pink-600 hover:bg-pink-700 text-white font-bold px-6 py-2.5 rounded-xl shadow transition">Clear Filters</button>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-6">
                  {/* Batch Tracker intentionally queries the unmerged Garments array to keep batch accounting separated visually */}
                  {batchItems.map((item) => (
                    <div key={`btch-${item?.id}`} className="bg-white rounded-3xl shadow-sm hover:shadow-xl border border-stone-200/80 transition duration-300 overflow-hidden flex flex-col group relative">
                      
                      {item?.total_pieces === 0 && (
                        <div className="absolute top-4 right-4 bg-stone-900 text-white text-[10px] font-black uppercase tracking-widest px-3 py-1.5 rounded-full z-10 shadow-lg">Sold Out</div>
                      )}
                      <div onClick={() => openProductModal(item, 'sell')} className="relative h-64 bg-[#f2ece4] overflow-hidden shrink-0 flex items-center justify-center pt-2 cursor-pointer">
                        {item?.image ? (<img src={item.image} alt={item.name} className={`w-full h-full object-cover transition duration-500 ${item?.total_pieces === 0 ? 'opacity-50 grayscale' : 'group-hover:scale-105'}`} />) : (<span className="text-6xl text-stone-300 select-none">👗</span>)}
                        <div className="absolute bottom-3 right-3 bg-[#eae4dc]/90 backdrop-blur-md text-stone-900 px-3 py-1 rounded-full text-xs font-black shadow-md">{item?.total_pieces} pcs left</div>
                      </div>

                      <div className="p-5 flex flex-col justify-between flex-1">
                        <div onClick={() => openProductModal(item, 'sell')} className="cursor-pointer">
                          <div className="flex justify-between items-start mb-1">
                            <h3 className="font-black text-lg text-stone-900 leading-tight group-hover:text-pink-600 transition pr-2">{String(item?.name || 'Unnamed')}</h3>
                            {item?.color && item.color !== 'N/A' && (
                              <span className="bg-stone-100 text-stone-600 border border-stone-200 text-[9px] font-black uppercase tracking-widest px-2 py-1 rounded-md shrink-0">
                                {String(item.color)}
                              </span>
                            )}
                          </div>
                          <span className="text-xs font-bold text-stone-400 mb-2 block">{String(item?.category || 'Uncategorized')}</span>
                          <div className="mt-2 flex items-baseline gap-2">
                            <span className="text-2xl font-black text-stone-900">₱{parseFloat(item?.selling_price || 0).toFixed(2)}</span>
                          </div>
                          {latestPriceOf(item, parseFloat(item?.selling_price) || 0) !== (parseFloat(item?.selling_price) || 0) && (
                            <span className="block text-[11px] font-bold text-amber-700 mt-1">Sells at ₱{latestPriceOf(item).toFixed(2)} (newest batch price)</span>
                          )}
                          {showProfit && <span className="inline-block bg-pink-100 text-pink-800 text-[11px] font-black px-2.5 py-0.5 rounded-md mt-1.5">+₱{unitProfitOf(item).toFixed(2)} profit / ea</span>}
                        </div>

                        <div className="mt-4 pt-3 border-t border-stone-100 grid grid-cols-4 gap-1 mb-4">
                          {parseSafeArray(item?.sizes).map((s) => (
                            <div key={`bsz-${s?.size}`} className={`text-center py-1 rounded border text-[11px] font-black ${s?.quantity > 0 ? 'bg-[#f9f6f0] text-stone-700 border-stone-200' : 'bg-red-50 text-red-500 border-red-200 opacity-60'}`}>{displaySize(s?.size)}: {s?.quantity}</div>
                          ))}
                        </div>

                        <div className="pt-2 border-t border-stone-100 flex gap-2">
                          <button onClick={() => openEditModal(item)} className="flex-1 bg-amber-50 hover:bg-amber-100 text-amber-700 border border-amber-200 font-extrabold py-2 rounded-xl text-xs transition flex items-center justify-center gap-1">
                            <span>✏️</span> Edit
                          </button>
                          <button onClick={() => archiveItem(item)} className="bg-stone-100 hover:bg-stone-200 text-stone-700 border border-stone-300 font-extrabold py-2 px-3 rounded-xl text-xs transition flex items-center justify-center" title="Archive this item">
                            🗄️
                          </button>
                          <button onClick={() => handleDeleteGarment(item.id)} className="bg-rose-50 hover:bg-rose-100 text-rose-600 border border-rose-200 font-extrabold py-2 px-3 rounded-xl text-xs transition flex items-center justify-center" title="Delete this style">
                            🗑️
                          </button>
                        </div>
                      </div>

                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div>
                <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-8">
                  <div>
                    <h2 className="text-2xl md:text-3xl font-black text-stone-900 tracking-tight">Active Batch Tracker</h2>
                    <p className="text-stone-500 text-sm mt-1">Click a batch to view its items, or manage and delete batches below</p>
                  </div>
                  <button onClick={() => openAddBatchWizard('')} className="bg-stone-900 hover:bg-black text-white font-black px-5 py-2.5 rounded-xl shadow-md transition active:scale-95 flex items-center gap-2 text-sm shrink-0">
                    <span className="text-lg leading-none">📦</span> Import New Batch
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2 mb-6">
                  <div className="relative flex-1 min-w-[180px] sm:max-w-xs">
                    <span className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-stone-400">🔍</span>
                    <input type="text" placeholder="Search batches..." value={batchFilter.search} onChange={(e) => setBatchFilter({ ...batchFilter, search: e.target.value })} className="w-full pl-9 pr-3 py-2 bg-white border border-stone-300 rounded-xl text-sm font-bold text-stone-800 shadow-sm focus:outline-none focus:ring-2 focus:ring-pink-500" />
                  </div>
                  <FiltersButton
                    groups={[
                      { label: 'Status', value: batchFilter.status, onChange: (status) => setBatchFilter(f => ({ ...f, status })), options: [['All', 'All'], ['On-hand', 'On-hand'], ['Pre-order', 'Pre-order']] },
                      { label: 'Visibility', value: batchFilter.visibility, onChange: (visibility) => setBatchFilter(f => ({ ...f, visibility })), options: [['All', 'All'], ['Shown', 'Shown'], ['Hidden', 'Hidden']] },
                      { label: 'Stock', value: batchFilter.stock, onChange: (stock) => setBatchFilter(f => ({ ...f, stock })), options: [['All', 'All'], ['Has Stock', 'Has stock'], ['Sold Out', 'Sold out']] },
                    ]}
                    onClear={() => setBatchFilter(f => ({ ...f, status: 'All', visibility: 'All', stock: 'All' }))}
                  />
                  <select aria-label="Sort batches" value={batchFilter.sort} onChange={(e) => setBatchFilter({ ...batchFilter, sort: e.target.value })} className="bg-white border border-stone-300 rounded-xl px-3 py-2 text-sm font-bold text-stone-800 shadow-sm focus:outline-none focus:ring-2 focus:ring-pink-500">
                    <option value="pieces">Most pieces left</option>
                    <option value="newest">Newest first</option>
                    <option value="name">A–Z</option>
                  </select>
                  <span className="text-xs font-black text-stone-500">{batchTrackerData.length} of {allTrackedBatches.length} batches</span>
                </div>

                {batchTrackerData.length === 0 ? (
                  <div className="bg-white rounded-3xl p-12 text-center border-2 border-dashed border-stone-200 max-w-xl mx-auto my-12 shadow-sm">
                    <span className="text-5xl block mb-3">📦</span>
                    <h3 className="text-lg font-bold text-stone-800 mb-1">{allTrackedBatches.length ? 'No Batches Match' : 'No Batches Tracked'}</h3>
                    <p className="text-stone-500 text-sm mb-6">{allTrackedBatches.length ? 'No batch matches this search and these filters.' : 'You haven\'t assigned any styles to a batch yet. Click "Import New Batch" to group styles together.'}</p>
                    {allTrackedBatches.length > 0 && <button type="button" onClick={() => setBatchFilter({ search: '', status: 'All', visibility: 'All', stock: 'All', sort: batchFilter.sort })} className="bg-pink-600 hover:bg-pink-700 text-white font-bold px-6 py-2.5 rounded-xl shadow transition">Clear Filters</button>}
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                    {batchTrackerData.map((batch, index) => (
                      <div key={`btd-${index}`} className="bg-white rounded-3xl p-6 shadow-sm border border-stone-200 flex flex-col justify-between hover:shadow-xl hover:border-pink-300 transition group">
                        <div onClick={() => setSelectedBatch(batch.name)} className="cursor-pointer">
                          <div className="flex flex-wrap justify-between items-start gap-1.5 mb-4">
                            <span className="bg-stone-100 text-stone-700 text-[10px] font-black uppercase tracking-widest px-2.5 py-1 rounded border border-stone-200 group-hover:bg-pink-50 transition">
                              {batch?.styles_count} Styles Inside
                            </span>
                            <span className={`text-[10px] font-black uppercase tracking-widest px-2.5 py-1 rounded border ${batch?.status === 'Pre-order' ? 'bg-pink-50 text-pink-700 border-pink-200' : 'bg-emerald-50 text-emerald-700 border-emerald-200'}`}>
                              {batch?.status === 'Pre-order' ? 'Pre-order' : '📦 On-hand'}
                            </span>
                            {batch?.hidden && <span className="inline-flex items-center gap-1 bg-stone-800 text-white text-[10px] font-black uppercase tracking-widest px-2.5 py-1 rounded border border-stone-800"><VisibilityIcon hidden className="w-3.5 h-3.5" /> Hidden</span>}
                            {batch?.pieces_left === 0 && <span className="bg-red-50 text-red-600 text-[10px] font-black uppercase tracking-widest px-2.5 py-1 rounded border border-red-200">Sold Out</span>}
                          </div>
                          <h3 className="text-xl font-black text-stone-900 leading-tight mb-6 group-hover:text-pink-600 transition">{String(batch?.name || 'Unnamed')}</h3>
                          
                          <div className="space-y-4 mb-6">
                            <div>
                              <span className="text-xs font-bold text-stone-400 uppercase block mb-0.5">Total Pieces Remaining</span>
                              <span className="text-3xl font-black text-stone-900">{batch?.pieces_left} <span className="text-sm font-bold text-stone-400">pcs</span></span>
                            </div>
                            <div>
                              <span className="text-xs font-bold text-stone-400 uppercase block mb-0.5">Total Sold</span>
                              <span className="text-3xl font-black text-emerald-600">{batch?.pieces_sold || 0} <span className="text-sm font-bold text-stone-400">pcs</span></span>
                              <span className="block text-xs font-bold text-stone-500 mt-0.5">₱{parseFloat(batch?.profit_earned || 0).toFixed(2)} / ₱{(parseFloat(batch?.profit_earned || 0) + parseFloat(batch?.value_left || 0) + parseFloat(batch?.held_value || 0)).toFixed(2)} earned</span>
                              {batch?.held_pieces > 0 && <span className="block text-xs font-bold text-pink-700 mt-0.5">{batch.held_pieces} pcs held for online orders</span>}
                            </div>
                            <div>
                              <span className="text-xs font-bold text-stone-400 uppercase block mb-0.5">Potential Profit</span>
                              <span className="text-2xl font-black text-pink-600">₱{parseFloat(batch?.potential_profit || 0).toFixed(2)}</span>
                              <span className="block text-xs font-bold text-stone-500 mt-0.5">All pieces sold, minus ₱{parseFloat(batch?.expenses || 0).toFixed(2)} expenses</span>
                            </div>
                          </div>
                        </div>

                        <div className="pt-4 border-t border-stone-100 grid grid-cols-2 gap-1 mb-2">
                          {['On-hand', 'Pre-order'].map(opt => (
                            <button
                              key={`batch-status-${batch.name}-${opt}`} type="button"
                              onClick={() => { if (batch.status !== opt) handleSetBatchStatus(batch.name, opt); }}
                              className={`py-1.5 rounded-lg text-[11px] font-black uppercase tracking-wider border transition ${
                                batch.status === opt ? (opt === 'Pre-order' ? 'bg-pink-600 text-white border-pink-600' : 'bg-emerald-600 text-white border-emerald-600') : 'bg-white text-stone-500 border-stone-200 hover:bg-stone-100'
                              }`}
                              title={opt === 'Pre-order' ? 'Mark this batch as still on its way' : 'Mark this batch as arrived'}
                            >
                              {opt === 'Pre-order' ? 'Pre-order' : '📦 On-hand'}
                            </button>
                          ))}
                        </div>
                        <button
                          type="button"
                          onClick={() => handleSetBatchHidden(batch.name, !batch.hidden)}
                          className={`w-full py-1.5 mb-2 rounded-lg text-[11px] font-black uppercase tracking-wider border transition flex items-center justify-center gap-1.5 ${batch.hidden ? 'bg-stone-800 border-stone-800 text-white hover:bg-black' : 'bg-white border-stone-200 text-stone-500 hover:bg-stone-100'}`}
                          title={batch.hidden ? 'Customers cannot see this batch. Click to show it.' : 'Customers can see this batch. Click to hide it.'}
                        >
                          <VisibilityIcon hidden={batch.hidden} />
                          {batch.hidden ? 'Hidden from customers · Show' : 'Visible to customers · Hide'}
                        </button>
                        <div className="flex gap-2">
                          <button onClick={() => setSelectedBatch(batch.name)} className="flex-1 bg-[#f2ece4] hover:bg-[#eae4dc] text-stone-800 font-extrabold py-2 rounded-xl text-xs transition text-center">
                            View Items
                          </button>
                          <button onClick={() => openRenameBatchModal(batch.name)} className="bg-amber-50 hover:bg-amber-100 text-amber-700 border border-amber-200 font-extrabold py-2 px-3 rounded-xl text-xs transition" title="Rename batch">
                            ✏️
                          </button>
                          <button onClick={() => handleDeleteBatch(batch.name)} className="bg-rose-50 hover:bg-rose-100 text-rose-600 border border-rose-200 font-extrabold py-2 px-3 rounded-xl text-xs transition" title="Delete whole batch">
                            🗑️
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* TAB 2: SALES HISTORY LOG VIEW */}
        {activeTab === 'history' && (
          <div className="animate-fade-in max-w-6xl mx-auto">
            <div className="flex flex-col sm:flex-row justify-between items-start sm:items-end gap-4 mb-6">
              <div>
                <h2 className="text-2xl md:text-3xl font-black text-stone-900 tracking-tight">Fleurette Sales History</h2>
                <p className="text-stone-500 text-sm mt-1">Every recorded transaction and collected pre-order revenue</p>
              </div>
              <div className="flex items-center gap-2">
                {!isStaff && <button onClick={handleClearAllHistory} className="bg-rose-50 hover:bg-rose-100 text-rose-600 font-extrabold px-4 py-2 rounded-xl text-xs border border-rose-200 transition h-[38px] flex items-center gap-1">
                  <span>🗑️</span> Clear History
                </button>}
                
                <div className="flex items-center gap-2 bg-white p-1 rounded-xl shadow-sm border border-stone-200 h-[38px]">
                  <span className="text-xs font-extrabold text-stone-400 pl-2 uppercase">Status:</span>
                  <select value={historyFilterStatus} onChange={(e) => setHistoryFilterStatus(e.target.value)} className="text-sm font-bold bg-[#f9f6f0] border border-stone-200 rounded-lg px-2 py-1 text-stone-800 focus:outline-none focus:ring-2 focus:ring-pink-500 cursor-pointer">
                    <option value="All">All</option>
                    <option value="Pending">Pending</option>
                    <option value="Shipped">Shipped</option>
                    <option value="Received">Received</option>
                  </select>
                </div>

                <div className="flex items-center gap-2 bg-white p-1 rounded-xl shadow-sm border border-stone-200 h-[38px]">
                  <span className="text-xs font-extrabold text-stone-400 pl-2 uppercase">Filter Date:</span>
                  <input type="date" value={historyFilterDate} onChange={(e) => setHistoryFilterDate(e.target.value)} className="text-sm font-bold bg-[#f9f6f0] border border-stone-200 rounded-lg px-3 py-1 text-stone-800 focus:outline-none focus:ring-2 focus:ring-pink-500" />
                  {historyFilterDate && (<button onClick={() => setHistoryFilterDate('')} className="bg-[#e6dece] hover:bg-stone-300 text-stone-800 text-xs font-extrabold px-3 py-1.5 rounded-lg transition">Show All</button>)}
                </div>
              </div>
            </div>

            <div className={`grid grid-cols-1 gap-6 mb-6 ${isStaff ? '' : 'md:grid-cols-2'}`}>
              <div className="bg-[#eae4dc] text-stone-900 rounded-3xl p-5 shadow-md border border-[#ddd5cc] flex justify-between items-center">
                <div>
                  <span className="text-xs text-pink-800 block uppercase font-extrabold tracking-widest mb-1">{historyFilterDate ? `Pieces Sold on ${historyFilterDate}` : 'Total Pieces Sold (All Time)'}</span>
                  <span className="text-3xl font-black text-stone-900">{historyTotalPieces} <span className="text-base font-normal text-stone-700">pcs</span></span>
                </div>
                <div className="text-3xl">🛍️</div>
              </div>
              {/* Staff accounts don't see the shop's total revenue. */}
              {!isStaff && <div className="bg-gradient-to-br from-pink-900 to-[#52453c] text-white rounded-3xl p-5 shadow-xl border border-pink-800 flex justify-between items-center">
                <div>
                  <span className="text-xs text-pink-300 block uppercase font-extrabold tracking-widest mb-1">{historyFilterDate ? `Revenue Collected on ${historyFilterDate}` : 'Total Revenue (All Time)'}</span>
                  <span className="text-3xl font-black text-pink-400">₱{(historyTotalEarned || 0).toFixed(2)}</span>
                </div>
                <div className="text-3xl">🌸</div>
              </div>}
            </div>

            {filteredUnifiedHistory.length === 0 ? (
              <div className="bg-white rounded-3xl p-12 text-center border-2 border-dashed border-stone-200 max-w-xl mx-auto my-12 shadow-sm">
                <span className="text-5xl block mb-3">🌸</span>
                <h3 className="text-lg font-bold text-stone-800 mb-1">No Activity Found</h3>
                <p className="text-stone-500 text-sm mb-6">We couldn't find any transactions matching your filters.</p>
                <button onClick={() => {setHistoryFilterDate(''); setHistoryFilterStatus('All');}} className="bg-pink-600 hover:bg-pink-700 text-white font-bold px-6 py-2.5 rounded-xl shadow transition">Clear Filters</button>
              </div>
            ) : (
              <div className="bg-white rounded-3xl shadow-sm overflow-hidden border border-stone-200 w-full">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-[#f2ece4] text-stone-700 text-xs uppercase tracking-wider font-extrabold border-b border-stone-200">
                      <th className="p-4">Date &amp; Time</th>
                      <th className="p-4">Transaction / Style Name</th>
                      <th className="p-4 text-center">Details</th>
                      <th className="p-4 text-center">Quantity</th>
                      <th className="p-4 text-right">Revenue Collected</th>
                      <th className="p-4 text-center">Fulfillment Status</th>
                      <th className="p-4 text-center">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-200/80">
                    {filteredUnifiedHistory.map((log) => {
                      const currentStatus = String(log?.status || 'Pending');
                      return (
                      <tr key={`log-${log?.id}`} className="hover:bg-[#f9f6f0] transition">
                        <td className="p-4 text-sm font-bold text-stone-500 align-top whitespace-nowrap">
                          📅 {String(log?.date || 'N/A')}
                          {recordedTime(log?.created_at) && <span data-test="history-time" className="block text-xs text-stone-400 mt-0.5">{recordedTime(log.created_at)}</span>}
                        </td>
                        
                        <td className="p-4 font-black text-stone-900 text-base align-top">
                          {log?.isPreOrder ? (
                            <div className="flex flex-col cursor-pointer group w-fit" onClick={() => setViewPreOrder(log)}>
                              <span className="text-pink-600 group-hover:text-pink-800 transition mb-1">📝 Pre-Order</span>
                              
                              {/* Display Individual Items */}
                              {log.itemsArray && log.itemsArray.length > 0 ? (
                                log.itemsArray.map((it, i) => (
                                  <span key={`lo-${i}`} className="text-xs text-stone-800 font-bold block leading-snug">• {it.item_name}</span>
                                ))
                              ) : (
                                <span className="text-xs text-stone-800 font-bold block leading-snug">• {String(log?.name || '')}</span>
                              )}

                              <span className="text-[11px] font-bold text-stone-500 mt-1.5 flex items-center gap-2">
                                <span>👤 By: {log?.customer_name || 'Unnamed'}</span>
                                {!!(String(log?.recipient_name || '').trim() || String(log?.contact_number || '').trim() || String(log?.address || '').trim()) && (
                                   <span className="bg-[#f2ece4] px-1.5 py-0.5 rounded-md text-stone-600 group-hover:bg-pink-100 group-hover:text-pink-700 transition uppercase text-[9px]">
                                     🔍 Zoom Info
                                   </span>
                                )}
                              </span>
                              {log.discount > 0 && (
                                <span className="block w-fit mt-1.5 bg-pink-50 text-pink-700 border border-pink-200 text-[10px] font-black px-2 py-0.5 rounded-md">
                                  {log.promo_code ? `${log.promo_code} · ` : ''}-₱{log.discount.toFixed(2)}
                                </span>
                              )}
                              <PaymentBadge method={log.payment_method} split={log.payment_split} className="mt-1.5" />
                            </div>
                          ) : log?.isSaleGroup && log.lines.length > 1 ? (
                            <div className="flex flex-col w-fit">
                              <span className="text-pink-600 mb-1">🛍️ Sale · {log.lines.length} items</span>
                              {log.lines.map((line, i) => {
                                const color = (garments || []).find(g => g?.id === line.garment_id)?.color;
                                return (
                                  <span key={`sl-${i}`} className="text-xs text-stone-800 font-bold block leading-snug">
                                    • {line.name}{normColorKey(color) ? ` (${color})` : ''} ×{line.qty}
                                  </span>
                                );
                              })}
                              {log.discount > 0 && (
                                <span className="block w-fit mt-1.5 bg-pink-50 text-pink-700 border border-pink-200 text-[10px] font-black px-2 py-0.5 rounded-md">
                                  {log.promo_code ? `${log.promo_code} · ` : ''}-₱{log.discount.toFixed(2)}
                                </span>
                              )}
                              <PaymentBadge method={log.payment_method} split={log.payment_split} className="mt-1.5" />
                              <PopupBadge name={popupName(log.popup)} className="mt-1" />
                              <SaleNote note={log.note} />
                            </div>
                          ) : (
                            <>
                              {String(log?.name || '')}
                              {log?.discount > 0 && (
                                <span className="block w-fit mt-1 bg-pink-50 text-pink-700 border border-pink-200 text-[10px] font-black px-2 py-0.5 rounded-md">
                                  {log.promo_code ? `${log.promo_code} · ` : ''}-₱{log.discount.toFixed(2)}
                                </span>
                              )}
                              <PaymentBadge method={log?.payment_method} split={log?.payment_split} className="mt-1" />
                              <PopupBadge name={popupName(log?.popup)} className="mt-1" />
                              <SaleNote note={log?.note} />
                            </>
                          )}
                        </td>

                        <td className="p-4 text-center align-top">
                          {log?.isSaleGroup && log.lines.length > 1 ? (
                            <div className="flex flex-col gap-1 items-center mt-6">
                              {log.lines.map((line, i) => (
                                <span key={`gsz-${i}`} className="bg-[#f2ece4] text-stone-800 font-black text-[10px] px-2 py-0.5 rounded border border-stone-300">
                                  {displaySize(line.size)}
                                </span>
                              ))}
                            </div>
                          ) : log?.isPreOrder && log.itemsArray && log.itemsArray.length > 0 ? (
                            <div className="flex flex-col gap-1 items-center mt-6">
                              {log.itemsArray.map((it, i) => (
                                <span key={`sz-${i}`} className="bg-[#f2ece4] text-stone-800 font-black text-[10px] px-2 py-0.5 rounded border border-stone-300">
                                  {displaySize(it.size)}
                                </span>
                              ))}
                            </div>
                          ) : (
                            <span className="bg-[#f2ece4] text-stone-800 font-black text-xs px-3 py-1.5 rounded-lg border border-stone-300">
                               {displaySize(log?.size).includes(',') ? 'Mixed Sizes' : displaySize(log?.size)}
                            </span>
                          )}
                        </td>
                        <td className="p-4 text-center font-black text-stone-900 text-base align-top">{log?.qty || 0} pcs</td>
                        <td className="p-4 text-right font-black text-pink-600 text-lg align-top">+₱{(parseFloat(log?.earned) || 0).toFixed(2)}</td>
                        
                        <td className="p-4 text-center align-top">
                          <select 
                            value={currentStatus} 
                            onChange={(e) => log.isSaleGroup ? handleUpdateSaleGroupStatus(log.logIds, e.target.value) : handleUpdateFulfillmentStatus(log.isPreOrder, log.originalId, e.target.value)}
                            className={`text-[10px] font-black uppercase tracking-widest px-2.5 py-1.5 rounded-lg border outline-none cursor-pointer transition shadow-2xs ${
                              currentStatus === 'Received' ? 'bg-emerald-50 text-emerald-700 border-emerald-200' :
                              currentStatus === 'Shipped' ? 'bg-sky-50 text-sky-700 border-sky-200' :
                              'bg-amber-50 text-amber-700 border-amber-200'
                            }`}
                          >
                            <option value="Pending" className="text-stone-800 bg-white">PENDING</option>
                            <option value="Shipped" className="text-stone-800 bg-white">SHIPPED</option>
                            <option value="Received" className="text-stone-800 bg-white">RECEIVED</option>
                          </select>
                        </td>

                        <td className="p-4 text-center align-top">
                          {log?.isPreOrder ? (
                            <span className="text-[10px] text-stone-400 font-bold uppercase">Pre-Order Tab</span>
                          ) : (
                            <div className="flex justify-center gap-1.5">
                            <button
                              onClick={() => openEditSale(log)}
                              className="bg-amber-50 hover:bg-amber-100 text-amber-700 border border-amber-200 font-extrabold px-3 py-1.5 rounded-lg text-xs transition"
                              title="Edit Sale"
                            >
                              ✏️
                            </button>
                            <button 
                              onClick={() => log.isSaleGroup && log.logIds.length > 1 ? handleDeleteSaleGroup(log.logIds) : handleDeleteSalesHistory(log.originalId)} 
                              className="bg-rose-50 hover:bg-rose-100 text-rose-600 border border-rose-200 font-extrabold px-3 py-1.5 rounded-lg text-xs transition" 
                              title="Delete Sales Record"
                            >
                              🗑️
                            </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    )})}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* TAB 3: NET PROFIT ANALYTICS VIEW */}
        {activeTab === 'analytics' && (
          <div className="animate-fade-in max-w-6xl mx-auto">
            <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-6">
              <div>
                <h2 className="text-2xl md:text-3xl font-black text-stone-900 tracking-tight">Net Profit Analytics</h2>
                <p className="text-stone-500 text-sm mt-1">Track itemized arrival batch costs to calculate true Fleurette net earnings</p>
              </div>
              
              <div className="flex items-center gap-2 w-full sm:w-auto mt-4 sm:mt-0">
                <div className="flex items-center gap-2 bg-white p-1 rounded-xl shadow-sm border border-stone-200">
                  <span className="text-xs font-extrabold text-stone-400 pl-2 uppercase">Batch:</span>
                  <select 
                    value={analyticsFilterBatch} 
                    onChange={(e) => setAnalyticsFilterBatch(e.target.value)}
                    className="text-sm font-bold bg-[#f9f6f0] border border-stone-200 rounded-lg px-2 py-1.5 text-stone-800 focus:outline-none focus:ring-2 focus:ring-pink-500 cursor-pointer"
                  >
                    <option value="All">All</option>
                    {Array.from(new Set((garments || []).map(g => String(g?.batch_name || 'Uncategorized'))))
                      .filter(b => b !== 'Uncategorized' && b.trim() !== '')
                      .sort()
                      .map(batch => (
                        <option key={`filter-analytics-${batch}`} value={batch}>{batch}</option>
                    ))}
                  </select>
                </div>
                <button onClick={() => setShowExpenseModal(true)} className="bg-pink-600 hover:bg-pink-700 text-white font-extrabold px-5 py-2.5 rounded-xl shadow-md transition active:scale-95 flex items-center gap-2 text-sm shrink-0">
                  <span className="text-lg leading-none">+</span> Record Expense
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-8">
              <div className="bg-white rounded-3xl p-6 shadow-sm border border-stone-200 flex flex-col justify-between">
                <div>
                  <span className="text-xs font-black text-stone-400 uppercase tracking-widest block mb-1">Gross Revenue (Sales &amp; Pre-Orders)</span>
                  <span className="text-3xl font-black text-stone-900">₱{(totalGrossSalesProfit || 0).toFixed(2)}</span>
                </div>
                <div className="mt-4 pt-3 border-t border-stone-100 flex items-center justify-between text-xs font-bold text-stone-500"><span>Total cash collected</span><span className="text-lg">🌸</span></div>
              </div>

              <div className="bg-white rounded-3xl p-6 shadow-sm border border-stone-200 flex flex-col justify-between">
                <div>
                  <span className="text-xs font-black text-rose-500 uppercase tracking-widest block mb-1">Total Batch Expenses</span>
                  <span className="text-3xl font-black text-rose-600">-₱{(totalBatchExpenses || 0).toFixed(2)}</span>
                </div>
                <div className="mt-4 pt-3 border-t border-stone-100 flex items-center justify-between text-xs font-bold text-stone-500"><span>Shipping, trims &amp; customs</span><span className="text-lg">💸</span></div>
              </div>

              <div className={`rounded-3xl p-6 shadow-xl border flex flex-col justify-between text-white ${actualNetProfit >= 0 ? 'bg-gradient-to-br from-pink-900 to-[#52453c] border-pink-800' : 'bg-gradient-to-br from-rose-900 to-[#52453c] border-rose-800'}`}>
                <div>
                  <span className="text-xs uppercase tracking-widest block mb-1 font-extrabold text-pink-300">Real Net Profit (Cash in Hand)</span>
                  <span className="text-4xl font-black tracking-tight">₱{(actualNetProfit || 0).toFixed(2)}</span>
                </div>
                <div className="mt-4 pt-3 border-t border-white/10 flex items-center justify-between text-xs font-extrabold text-stone-200"><span>Gross Revenue minus Expenses</span><span className="text-xl">{actualNetProfit >= 0 ? '📈' : '📉'}</span></div>
              </div>
            </div>

            <div className="bg-white rounded-3xl shadow-sm border border-stone-200 overflow-hidden w-full">
              <div className="p-5 border-b border-stone-200 bg-[#f2ece4] flex justify-between items-center">
                <h3 className="font-black text-stone-900 text-base flex items-center gap-2"><span>📑</span> Recorded Batch Expenses &amp; Shipping Logs</h3>
                <span className="text-xs font-bold text-stone-600 bg-white px-3 py-1 rounded-lg border border-stone-200">{analyticsExpenses.length} Records</span>
              </div>

              {analyticsExpenses.length === 0 ? (
                <div className="p-12 text-center max-w-md mx-auto my-6">
                  <span className="text-5xl block mb-3">📑</span>
                  <h4 className="text-base font-bold text-stone-800 mb-1">No Expenses Logged Yet</h4>
                  <p className="text-stone-500 text-sm mb-6">When a new shipment of garments arrives, click the button above to input itemized shipping fees, trims, or customs costs!</p>
                  <button onClick={() => setShowExpenseModal(true)} className="bg-pink-600 hover:bg-pink-700 text-white font-extrabold px-5 py-2 rounded-xl text-xs shadow transition">+ Record First Expense</button>
                </div>
              ) : (
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-[#f2ece4] text-stone-700 text-xs uppercase tracking-wider font-extrabold border-b border-stone-200">
                      <th className="p-4 w-32">Date Logged</th>
                      <th className="p-4">Batch / Expense Title &amp; Itemized Breakdown</th>
                      <th className="p-4 text-right">Total Amount (₱)</th>
                      <th className="p-4 text-center">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-200/80">
                    {analyticsExpenses.map((item) => (
                      <tr key={`exp-${item?.id}`} className="hover:bg-[#f9f6f0] transition">
                        <td className="p-4 text-sm font-bold text-stone-500 align-top">📅 {String(item?.date || 'N/A')}</td>
                        <td className="p-4 align-top">
                          <div className="font-black text-stone-900 text-base">{String(item?.title || '')}</div>
                          {parseSafeArray(item?.breakdown).length > 0 && (
                            <div className="flex flex-wrap gap-1.5 mt-2">
                              {parseSafeArray(item?.breakdown).map((b, idx) => (
                                <span key={`exp-b-${idx}`} className="text-xs bg-[#f2ece4] text-stone-700 font-bold px-2.5 py-1 rounded-md border border-stone-300 shadow-2xs flex items-center gap-1.5">
                                  <span>{String(b?.name || 'Item')}:</span>
                                  <span className="text-rose-600 font-black">₱{(parseFloat(b?.cost) || 0).toFixed(2)}</span>
                                </span>
                              ))}
                            </div>
                          )}
                        </td>
                        <td className="p-4 text-right font-black text-rose-600 text-base align-top">-₱{(parseFloat(item?.amount) || 0).toFixed(2)}</td>
                        <td className="p-4 text-center align-top">
                          <div className="flex justify-center gap-1.5">
                            <button onClick={() => openEditExpenseModal(item)} className="bg-amber-500 hover:bg-amber-600 text-white font-extrabold p-2 rounded-lg text-xs transition shadow-2xs" title="Edit expense record">✏️ Edit</button>
                            <button onClick={() => handleDeleteExpense(item.id)} className="bg-rose-50 hover:bg-rose-100 text-rose-600 border border-rose-200 font-extrabold p-2 rounded-lg text-xs transition" title="Delete expense record">🗑️ Delete</button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        )}

        {activeTab === 'reports' && <SalesReport transactions={reportTransactions()} />}

        {activeTab === 'staff' && !isStaff && <StaffTab showToast={showToast} />}

        {activeTab === 'archived' && (
          <ArchivedItemsTab items={archivedGarments} onRestore={(target) => setArchived(target, false)} />
        )}

        {activeTab === 'popups' && <PopUpsTab popups={popups} sales={mappedSales} onChanged={() => fetchData(true)} showToast={showToast} />}

        {/* TAB 4: PRE-ORDERS VIEW */}
        {activeTab === 'onlineorders' && (
          <div className="animate-fade-in max-w-6xl mx-auto">
            <h2 className="text-2xl md:text-3xl font-black text-stone-900 tracking-tight">Online Orders</h2>
            <p className="text-stone-500 text-sm mt-1 mb-6">Orders customers placed on the website. Their items are held for 24 hours. Confirm one to turn it into a pre-order.</p>
            {onlineOrders.length === 0 ? (
              <div className="bg-white rounded-3xl border border-stone-200 p-12 text-center text-stone-400 font-bold">No online orders yet.</div>
            ) : (
              <div className="bg-white rounded-3xl border border-stone-200 shadow-sm overflow-x-auto">
                <table className="w-full text-left min-w-[760px]">
                  <thead className="bg-[#f2ece4] text-xs font-black uppercase tracking-wider text-stone-600">
                    <tr><th className="p-4">Order</th><th className="p-4">Customer</th><th className="p-4">Items</th><th className="p-4 text-right">Total</th><th className="p-4 text-center">Status</th><th className="p-4 text-center">Actions</th></tr>
                  </thead>
                  <tbody className="divide-y divide-stone-200/80">
                    {onlineOrders.map(o => {
                      const hoursLeft = Math.max(0, Math.ceil((new Date(o.expires_at).getTime() - Date.now()) / 3600000));
                      const statusClass = o.status === 'Awaiting' ? 'bg-amber-50 text-amber-700 border-amber-200' : o.status === 'Confirmed' ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-stone-100 text-stone-500 border-stone-200';
                      return (
                        <tr key={`oo-${o.id}`} className="align-top hover:bg-[#f9f6f0] transition">
                          <td className="p-4"><span className="block font-black text-stone-900">{o.code}</span><span className="block text-xs font-bold text-stone-500">{new Date(o.created_at).toLocaleString()}</span></td>
                          <td className="p-4"><span className="block font-black text-stone-900">{o.customer_name}</span><span className="block text-xs font-bold text-stone-500">{o.contact_number}</span></td>
                          <td className="p-4">{(o.items || []).map((it, i) => (
                            <span key={`ooi-${o.id}-${i}`} className="block text-xs font-bold text-stone-800 leading-snug">• {it.item_name}{normColorKey(it.color) ? ` (${it.color})` : ''}, {displaySize(it.size)} ×{it.quantity}</span>
                          ))}</td>
                          <td className="p-4 text-right font-black text-pink-600">
                            ₱{parseFloat(o.total || 0).toFixed(2)}
                            {parseFloat(o.discount) > 0 && (
                              <span className="block w-fit ml-auto mt-1 bg-pink-50 text-pink-700 border border-pink-200 text-[10px] font-black px-2 py-0.5 rounded-md">
                                {o.promo_code ? `${o.promo_code} · ` : ''}-₱{parseFloat(o.discount).toFixed(2)}
                              </span>
                            )}
                          </td>
                          <td className="p-4 text-center">
                            <span className={`inline-block text-[10px] font-black uppercase tracking-widest px-2.5 py-1 rounded-lg border ${statusClass}`}>{o.status}</span>
                            {o.status === 'Awaiting' && <span className="block text-[11px] font-bold text-stone-500 mt-1">{hoursLeft}h left</span>}
                          </td>
                          <td className="p-4 text-center">
                            {o.status === 'Awaiting' ? (
                              <div className="flex justify-center gap-1.5">
                                <button type="button" onClick={() => handleOnlineOrderAction(o, 'confirm')} className="bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold px-3 py-1.5 rounded-lg text-xs transition">Confirm</button>
                                <button type="button" onClick={() => openOrderDiscount(o)} className="bg-pink-50 hover:bg-pink-100 text-pink-700 border border-pink-200 font-extrabold px-3 py-1.5 rounded-lg text-xs transition">Discount</button>
                                <button type="button" onClick={() => handleOnlineOrderAction(o, 'cancel')} className="bg-rose-50 hover:bg-rose-100 text-rose-600 border border-rose-200 font-extrabold px-3 py-1.5 rounded-lg text-xs transition">Cancel</button>
                              </div>
                            ) : o.status === 'Confirmed' ? (
                              <span className="text-[10px] text-stone-400 font-bold uppercase">Pre-Order Tab</span>
                            ) : <span className="text-stone-300">—</span>}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {activeTab === 'preorders' && (
          <div className="animate-fade-in max-w-7xl mx-auto">
            <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-6">
              <div>
                <h2 className="text-2xl md:text-3xl font-black text-stone-900 tracking-tight">Customer Pre-Orders</h2>
                <p className="text-stone-500 text-sm mt-1">Track custom reservations, down payments, and remaining balances</p>
              </div>
              <button
                onClick={() => setShowPreOrderModal(true)}
                className="bg-pink-600 hover:bg-pink-700 text-white font-extrabold px-5 py-2.5 rounded-xl shadow-md transition active:scale-95 flex items-center gap-2 text-sm shrink-0"
              >
                <span className="text-lg leading-none">+</span> Add Pre-Order
              </button>
            </div>

            <div className="bg-white rounded-3xl shadow-sm border border-stone-200 overflow-hidden w-full">
              <div className="p-5 border-b border-stone-200 bg-[#f2ece4] flex justify-between items-center">
                <h3 className="font-black text-stone-900 text-base flex items-center gap-2"><span>📝</span> Open Pre-Orders &amp; Reservations</h3>
                <span className="text-xs font-bold text-stone-600 bg-white px-3 py-1 rounded-lg border border-stone-200">{preOrders.length} Records</span>
              </div>

              {preOrders.length === 0 ? (
                <div className="p-12 text-center max-w-md mx-auto my-6">
                  <span className="text-5xl block mb-3">📝</span>
                  <h4 className="text-base font-bold text-stone-800 mb-1">No Pre-orders Found</h4>
                  <p className="text-stone-500 text-sm mb-6">You currently have no active pre-orders or reservations. Click below to add a new customer order.</p>
                  <button onClick={() => setShowPreOrderModal(true)} className="bg-pink-600 hover:bg-pink-700 text-white font-extrabold px-5 py-2 rounded-xl text-xs shadow transition">+ Add Pre-Order</button>
                </div>
              ) : (
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-[#f2ece4] text-stone-700 text-xs uppercase tracking-wider font-extrabold border-b border-stone-200">
                      <th className="p-4">Order Date</th>
                      <th className="p-4">Customer Info</th>
                      <th className="p-4">Item(s) &amp; Details</th>
                      <th className="p-4 text-center">Payment Status</th>
                      <th className="p-4 text-right">Balance Due</th>
                      <th className="p-4 text-center">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-200/80">
                    {preOrders.map((order) => {
                      const hasExtraDetails = !!(String(order?.recipient_name || '').trim() || String(order?.contact_number || '').trim() || String(order?.address || '').trim());

                      return (
                      <tr key={`po-${order?.id}`} className="hover:bg-[#f9f6f0] transition">
                        <td className="p-4 text-sm font-bold text-stone-500 align-top">📅 {String(order?.order_date || 'N/A')}</td>
                        
                        <td className="p-4 font-black text-stone-900 text-base cursor-pointer group align-top" onClick={() => setViewPreOrder(order)}>
                          <span className="group-hover:text-pink-600 transition block">{String(order?.customer_name || 'Unnamed')}</span>
                          {hasExtraDetails && (
                            <div className="text-[10px] font-bold text-stone-500 mt-1 flex items-center gap-1 uppercase bg-stone-100 px-2 py-0.5 rounded w-fit group-hover:bg-pink-50 group-hover:text-pink-600 transition">
                              <span>🔍 View Details</span>
                            </div>
                          )}
                        </td>

                        <td className="p-4">
                          <div className="font-bold text-stone-800">{String(order?.item_name || '')}</div>
                          <div className="text-[11px] font-bold text-stone-400 mt-0.5">Size: {displaySize(order?.size)} {order?.color && order.color !== 'N/A' ? `| Color: ${String(order.color)}` : ''}</div>
                          {parseSafeArray(order?.items).length > 1 && (
                            <div className="text-[10px] font-black text-pink-600 mt-0.5">{parseSafeArray(order.items).length} items — click to view</div>
                          )}
                        </td>
                        <td className="p-4 text-center align-top">
                          {order?.is_paid ? (
                            <span className="bg-emerald-100 text-emerald-800 font-black text-xs px-2.5 py-1 rounded-md border border-emerald-200 shadow-2xs">Fully Paid</span>
                          ) : (
                            <span className="bg-rose-50 text-rose-600 font-black text-xs px-2.5 py-1 rounded-md border border-rose-200 shadow-2xs">Pending</span>
                          )}
                        </td>
                        <td className="p-4 text-right font-black text-rose-600 text-base align-top">
                          {parseFloat(order?.balance) > 0 ? `₱${(parseFloat(order.balance) || 0).toFixed(2)}` : '₱0.00'}
                          {parseFloat(order?.discount) > 0 && (
                            <span className="block w-fit ml-auto mt-1 bg-pink-50 text-pink-700 border border-pink-200 text-[10px] font-black px-2 py-0.5 rounded-md">
                              {order.promo_code ? `${order.promo_code} · ` : ''}-₱{parseFloat(order.discount).toFixed(2)}
                            </span>
                          )}
                          <PaymentBadge method={order?.payment_method} split={parseSafeArray(order?.payment_split)} className="ml-auto mt-1" />
                        </td>
                        <td className="p-4 text-center align-top">
                          <div className="flex justify-center gap-1.5">
                            <button onClick={() => openEditPreOrderModal(order)} className="bg-amber-500 hover:bg-amber-600 text-white font-extrabold p-2 rounded-lg text-xs transition shadow-2xs" title="Edit Pre-order">✏️ Edit</button>
                            <button onClick={() => handleDeletePreOrder(order.id)} className="bg-rose-50 hover:bg-rose-100 text-rose-600 border border-rose-200 font-extrabold p-2 rounded-lg text-xs transition" title="Delete Pre-order">🗑️ Delete</button>
                          </div>
                        </td>
                      </tr>
                    )})}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        )}
      </main>

      {/* ========================================== */}
      {/* ZOOM PRE-ORDER MODAL                       */}
      {/* ========================================== */}
      {discountOrder && (() => {
        const { subtotal, discount, total } = orderDiscountTotals(discountOrder);
        return (
          <div onClick={() => setDiscountOrder(null)} className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 z-50 animate-fade-in">
            <div className="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl border border-stone-200" onClick={e => e.stopPropagation()}>
              <h2 className="text-xl font-black text-stone-900 tracking-tight">Discount for {discountOrder.order.code}</h2>
              <p className="text-stone-500 text-xs font-bold mt-1 mb-4">{discountOrder.order.customer_name}. Enter 0 to remove the discount.</p>
              <PromoFields value={discountOrder} onChange={(change) => setDiscountOrder({ ...discountOrder, ...change })} />
              <div className="mt-4 space-y-1 text-xs font-bold text-stone-600">
                <div className="flex justify-between"><span>Subtotal</span><span>₱{subtotal.toFixed(2)}</span></div>
                {discount > 0 && <div className="flex justify-between text-pink-700"><span>Discount</span><span>-₱{discount.toFixed(2)}</span></div>}
                <div className={`flex justify-between pt-1 border-t border-stone-200 text-sm font-black ${discount > subtotal ? 'text-rose-600' : 'text-stone-900'}`}>
                  <span>{discount > subtotal ? 'Discount is more than the order' : 'New total'}</span><span>₱{Math.max(0, total).toFixed(2)}</span>
                </div>
              </div>
              <div className="flex justify-end gap-2 mt-5">
                <button type="button" onClick={() => setDiscountOrder(null)} className="px-4 py-2 rounded-lg text-sm font-semibold text-stone-600 hover:bg-stone-100">Cancel</button>
                <button type="button" onClick={handleSaveOrderDiscount} disabled={discount > subtotal} className="bg-pink-600 hover:bg-pink-700 disabled:opacity-50 text-white font-extrabold px-5 py-2.5 rounded-xl shadow text-sm transition">Save Discount</button>
              </div>
            </div>
          </div>
        );
      })()}

      {viewPreOrder && (
        <div onClick={() => setViewPreOrder(null)} className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 z-50 animate-fade-in">
          <div className="bg-white rounded-3xl max-w-md w-full p-8 shadow-2xl border border-stone-200 relative" onClick={e => e.stopPropagation()}>
            <div className="flex justify-between items-start mb-6 border-b border-stone-100 pb-4">
              <div>
                <h2 className="text-2xl font-black text-stone-900 tracking-tight">Pre-Order Details</h2>
                <p className="text-stone-500 text-xs mt-1 font-bold">Order Ref: {viewPreOrder.id || viewPreOrder.originalId}</p>
              </div>
              <button onClick={() => setViewPreOrder(null)} className="text-stone-400 hover:text-rose-500 font-black text-3xl transition">&times;</button>
            </div>

            <div className="space-y-4">
              <div className="bg-[#f9f6f0] p-4 rounded-2xl border border-stone-200 shadow-sm">
                <h3 className="text-[10px] font-black uppercase text-pink-600 tracking-widest mb-3 flex items-center gap-1.5"><span>🚚</span> Customer & Delivery</h3>
                <div className="grid grid-cols-2 gap-y-4 gap-x-2 text-sm">
                  <div>
                    <span className="block text-[10px] font-bold text-stone-400 uppercase mb-0.5">Ordered By</span>
                    <span className="font-black text-stone-800 leading-tight block">{viewPreOrder.customer_name || viewPreOrder.customer || 'N/A'}</span>
                  </div>
                  <div>
                    <span className="block text-[10px] font-bold text-stone-400 uppercase mb-0.5">Recipient Name</span>
                    <span className="font-black text-stone-800 leading-tight block">{String(viewPreOrder.recipient_name || '').trim() ? viewPreOrder.recipient_name : 'Same as Customer'}</span>
                  </div>
                  <div className="col-span-2">
                    <span className="block text-[10px] font-bold text-stone-400 uppercase mb-0.5">Contact Number</span>
                    <span className="font-black text-stone-800 leading-tight block">{String(viewPreOrder.contact_number || '').trim() ? viewPreOrder.contact_number : 'Not provided'}</span>
                  </div>
                  <div className="col-span-2">
                    <span className="block text-[10px] font-bold text-stone-400 uppercase mb-0.5">Full Delivery Address</span>
                    <span className="font-black text-stone-800 leading-tight block">{String(viewPreOrder.address || '').trim() ? viewPreOrder.address : 'Not provided'}</span>
                  </div>
                </div>
              </div>

              <div className="bg-white p-4 rounded-2xl border border-stone-200 shadow-sm max-h-48 overflow-y-auto">
                <h3 className="text-[10px] font-black uppercase text-stone-400 tracking-widest mb-3 flex items-center gap-1.5"><span>🛍️</span> Garment Info</h3>
                {parseSafeArray(viewPreOrder.items).length > 0 ? (
                  <div className="space-y-2">
                    {parseSafeArray(viewPreOrder.items).map((it, idx) => (
                      <div key={`view-po-item-${idx}`} className="flex items-center justify-between border-b border-stone-100 last:border-0 pb-2 last:pb-0">
                        <p className="font-black text-sm text-stone-900 leading-tight">{it?.item_name}</p>
                        <div className="flex gap-1.5 shrink-0">
                          <span className="text-[11px] font-bold text-stone-500 bg-stone-100 px-2 py-1 rounded">x{it?.quantity || 1}</span>
                          <span className="text-[11px] font-bold text-stone-500 bg-stone-100 px-2 py-1 rounded">{displaySize(it?.size)}</span>
                          {it?.color && it.color !== 'N/A' && (
                            <span className="text-[11px] font-bold text-stone-500 bg-stone-100 px-2 py-1 rounded">{it.color}</span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <>
                    <p className="font-black text-lg text-stone-900 leading-tight">{viewPreOrder.item_name || String(viewPreOrder.name || '').replace('📝 Pre-Order: ', '').split(' (For:')[0]}</p>
                    <div className="flex gap-3 mt-1.5">
                      <span className="text-xs font-bold text-stone-500 bg-stone-100 px-2 py-1 rounded">Size: {displaySize(viewPreOrder.size)}</span>
                      {viewPreOrder.color && viewPreOrder.color !== 'N/A' && (
                        <span className="text-xs font-bold text-stone-500 bg-stone-100 px-2 py-1 rounded">Color: {viewPreOrder.color}</span>
                      )}
                    </div>
                  </>
                )}
              </div>

              <div className="flex items-center justify-between pt-2">
                 <div>
                    <span className="block text-[10px] font-bold text-stone-400 uppercase">Payment Status</span>
                    <span className={`text-base font-black ${viewPreOrder.is_paid || (viewPreOrder.balance && parseFloat(viewPreOrder.balance) <= 0) ? 'text-emerald-500' : 'text-rose-500'}`}>
                       {viewPreOrder.is_paid || (viewPreOrder.balance && parseFloat(viewPreOrder.balance) <= 0) ? '✅ Fully Paid' : `₱${parseFloat(viewPreOrder.balance).toFixed(2)} Balance`}
                    </span>
                    {parseFloat(viewPreOrder.discount) > 0 && (
                      <span className="block text-xs font-black text-pink-700 mt-0.5">
                        Discount{viewPreOrder.promo_code ? ` (${viewPreOrder.promo_code})` : ''}: -₱{parseFloat(viewPreOrder.discount).toFixed(2)}
                      </span>
                    )}
                    <PaymentBadge method={viewPreOrder.payment_method} split={viewPreOrder.payment_split} className="mt-1" />
                 </div>
                 <div className="text-right">
                    <span className="block text-[10px] font-bold text-stone-400 uppercase">Fulfillment</span>
                    <span className="text-base font-black text-sky-600 uppercase">{viewPreOrder.status || 'Pending'}</span>
                 </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ========================================== */}
      {/* ADD PRE-ORDER MODAL                        */}
      {/* ========================================== */}
      {showRenameBatchModal && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 z-50 animate-fade-in">
          <div className="bg-white rounded-3xl max-w-sm w-full p-6 shadow-2xl border border-stone-200">
            <div className="flex justify-between items-center border-b pb-3 mb-4 border-stone-100">
              <h2 className="text-lg font-black text-stone-900 flex items-center gap-2"><span>✏️</span> Rename Batch</h2>
              <button onClick={() => setShowRenameBatchModal(false)} className="text-stone-400 hover:text-stone-600 font-bold text-xl">&times;</button>
            </div>

            <form onSubmit={handleRenameBatchSubmit} className="space-y-4">
              <div>
                <label className="block text-xs font-bold text-stone-600 uppercase mb-1">New Batch Name</label>
                <input 
                  type="text" required 
                  value={batchRenameState.newName} 
                  onChange={(e) => setBatchRenameState({ ...batchRenameState, newName: e.target.value })}
                  className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-bold focus:ring-2 focus:ring-amber-500 focus:outline-none bg-[#f9f6f0]"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-stone-100">
                <button type="button" onClick={() => setShowRenameBatchModal(false)} className="px-4 py-2 rounded-lg text-sm font-semibold text-stone-600 hover:bg-stone-100">Cancel</button>
                <button type="submit" className="bg-amber-500 hover:bg-amber-600 text-white font-extrabold px-5 py-2 rounded-xl shadow text-sm transition">Save Name</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ========================================== */}
      {/* E-COMMERCE SHOWCASE & POS MODAL            */}
      {/* ========================================== */}
      {productModal.show && productModal.garment && (
        <div className="fixed inset-0 bg-[#3b322f]/70 backdrop-blur-md flex items-center justify-center p-4 z-50 animate-fade-in">
          <div className="bg-white rounded-3xl max-w-4xl w-full shadow-2xl overflow-hidden flex flex-col md:flex-row max-h-[90vh] relative border border-stone-200">
            
            <button 
              onClick={() => setProductModal({ show: false, garment: null, mode: 'sell', size: 'M', quantity: 1 })} 
              className="absolute top-4 right-4 z-10 bg-[#f2ece4] hover:bg-stone-300 text-stone-800 w-10 h-10 rounded-full flex items-center justify-center font-black text-lg transition shadow-sm"
              title="Close window"
            >
              ✖
            </button>

            <div className="w-full md:w-1/2 bg-gradient-to-br from-[#f9f6f0] to-[#e6dece] p-8 flex flex-col items-center justify-center relative min-h-[280px] md:min-h-full border-b md:border-b-0 md:border-r border-stone-200">
              {(() => {
                const photos = variantPhotoUrls(productModal.garment);
                if (photos.length === 0) return <div className="text-8xl select-none py-12">👗</div>;
                const shown = Math.min(modalPhotoIdx, photos.length - 1);
                const step = (n) => setModalPhotoIdx((shown + n + photos.length) % photos.length);
                return (
                  <>
                    <div className="relative w-full flex items-center justify-center">
                      <img
                        key={photos[shown]} src={photos[shown]} alt={productModal.garment.name}
                        onClick={() => setZoomedImage({ photos, index: shown })}
                        className="max-w-full max-h-[360px] object-contain drop-shadow-2xl cursor-pointer hover:scale-105 transition duration-300"
                        title="Click to view full screen"
                      />
                      {photos.length > 1 && (
                        <>
                          <button type="button" onClick={() => step(-1)} aria-label="Previous photo" className="absolute -left-4 top-1/2 -translate-y-1/2 w-8 h-8 rounded-full bg-white/85 hover:bg-white text-stone-800 font-black text-base leading-none shadow">‹</button>
                          <button type="button" onClick={() => step(1)} aria-label="Next photo" className="absolute -right-4 top-1/2 -translate-y-1/2 w-8 h-8 rounded-full bg-white/85 hover:bg-white text-stone-800 font-black text-base leading-none shadow">›</button>
                        </>
                      )}
                    </div>
                    {photos.length > 1 && (
                      <div className="flex gap-1.5 mt-4 overflow-x-auto max-w-full px-1 py-1">
                        {photos.map((url, i) => (
                          <button key={`pm-thumb-${i}`} type="button" onClick={() => setModalPhotoIdx(i)} className={`w-11 h-11 rounded-lg overflow-hidden shrink-0 border-2 transition ${i === shown ? 'border-pink-500' : 'border-transparent opacity-60 hover:opacity-100'}`}>
                            <img src={url} alt={`Photo ${i + 1}`} className="w-full h-full object-cover" />
                          </button>
                        ))}
                      </div>
                    )}
                  </>
                );
              })()}
              
              <span className="mt-4 text-xs font-bold text-stone-600 bg-white/90 px-3 py-1 rounded-full shadow-2xs border border-stone-200">
                Fleurette Stock: <strong className="text-stone-900">{productModal.garment.total_pieces} pcs</strong>
              </span>
            </div>

            <div className="w-full md:w-1/2 p-6 md:p-8 flex flex-col justify-between overflow-y-auto">
              <div>
                <span className="text-[11px] font-extrabold uppercase tracking-widest text-pink-600 block mb-1">
                  Fleurette Catalog • Style #{productModal.garment.id || 'MERGED'}
                </span>
                
                <h2 className="text-2xl sm:text-3xl font-black text-stone-900 leading-tight">{String(productModal.garment.name || '')}</h2>
                <div className="mt-3 flex items-baseline gap-3">
                  <span className="text-3xl font-black text-stone-900">₱{parseFloat(productModal.garment.selling_price || 0).toFixed(2)}</span>
                  {showProfit && <span className="text-sm font-bold text-stone-400 line-through">₱{parseFloat(productModal.garment.next_cost ?? productModal.garment.cost_price ?? 0).toFixed(2)}</span>}
                </div>

                {showProfit && (
                  <div className="mt-2 flex items-center gap-2">
                    <span className="bg-pink-100 text-pink-800 text-xs font-black px-3 py-1 rounded-lg">
                      +₱{unitProfitOf(productModal.garment).toFixed(2)} profit / unit
                    </span>
                  </div>
                )}
                {descDraft === null ? (
                  <>
                    <StyleDescription text={productModal.garment.description} className="mt-3" />
                    {!isStaff && <button type="button" onClick={() => setDescDraft(productModal.garment.description || '')} className="mt-2 text-xs font-extrabold text-amber-700 hover:text-amber-800 transition">
                      {productModal.garment.description ? '✏️ Edit description' : '+ Add description'}
                    </button>}
                  </>
                ) : (
                  <div className="mt-3 space-y-2">
                    <label className="block text-xs font-bold text-stone-600 uppercase">Description <span className="normal-case text-stone-400">(shown to customers; shared by every colour and batch)</span></label>
                    <textarea aria-label="Style description" rows={3} maxLength={1000} value={descDraft} onChange={(e) => setDescDraft(e.target.value)} placeholder="e.g. Lightweight linen, relaxed fit, perfect for the beach." className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-bold focus:ring-2 focus:ring-amber-500 focus:outline-none bg-[#f9f6f0]" />
                    <div className="flex gap-2">
                      <button type="button" onClick={saveDescription} disabled={descSaving} className="bg-pink-600 hover:bg-pink-700 disabled:opacity-50 text-white font-extrabold px-4 py-1.5 rounded-lg text-xs transition">{descSaving ? 'Saving…' : 'Save description'}</button>
                      <button type="button" onClick={() => setDescDraft(null)} disabled={descSaving} className="bg-white hover:bg-stone-50 border border-stone-300 text-stone-600 font-extrabold px-4 py-1.5 rounded-lg text-xs transition">Cancel</button>
                    </div>
                  </div>
                )}

                <div className="mt-6 pt-6 border-t border-stone-100">
                  <div className="flex bg-[#f2ece4] p-1 rounded-xl mb-4">
                    <button
                      type="button"
                      onClick={() => setProductModal({ ...productModal, mode: 'sell' })}
                      className={`flex-1 py-2 rounded-lg font-extrabold text-xs transition flex items-center justify-center gap-1.5 ${
                        productModal.mode === 'sell' ? 'bg-white text-pink-600 shadow-sm' : 'text-stone-600 hover:text-stone-900'
                      }`}
                    >
                      <span>🛍️</span> Record Sale
                    </button>
                    {!isStaff && <button
                      type="button"
                      onClick={() => setProductModal({ ...productModal, mode: 'restock' })}
                      className={`flex-1 py-2 rounded-lg font-extrabold text-xs transition flex items-center justify-center gap-1.5 ${
                        productModal.mode === 'restock' ? 'bg-white text-stone-900 shadow-sm' : 'text-stone-600 hover:text-stone-900'
                      }`}
                    >
                      <span>📦</span> Restock Batch
                    </button>}
                  </div>

                  <label className="block text-xs font-extrabold text-stone-500 uppercase mb-2">
                    1. Select Size ({productModal.mode === 'sell' ? 'To Deduct' : 'Arriving'}):
                  </label>
                  <div className="grid grid-cols-4 gap-2 mb-6">
                    {parseSafeArray(productModal.garment.sizes).map((s) => (
                      <button
                        type="button" key={s?.size} 
                        onClick={() => setProductModal({ ...productModal, size: s.size, quantity: 1 })}
                        disabled={productModal.mode === 'sell' && s?.quantity === 0}
                        className={`py-2.5 rounded-xl font-bold text-xs border flex flex-col items-center transition ${
                          productModal.size === s?.size 
                            ? productModal.mode === 'sell'
                              ? 'bg-pink-600 border-pink-600 text-white shadow-md scale-105 font-black'
                              : 'bg-[#eae4dc] border-[#c2b29a] text-stone-900 shadow-md scale-105 font-black'
                            : s?.quantity > 0 || productModal.mode === 'restock'
                              ? 'bg-[#f9f6f0] border-stone-300 text-stone-700 hover:bg-stone-200'
                              : 'bg-stone-100 border-stone-200 text-stone-300 cursor-not-allowed'
                        }`}
                      >
                        <span className="text-sm font-black">{displaySize(s?.size)}</span>
                        <span className="text-[10px] opacity-80">{s?.quantity} in stock</span>
                      </button>
                    ))}
                  </div>

                  <label className="block text-xs font-extrabold text-stone-500 uppercase mb-2">
                    2. Quantity &amp; Confirm:
                  </label>
                  {productModal.mode === 'sell' && saleCart.length > 0 && (
                    <p className="text-[11px] font-bold text-pink-700 mb-2">🛍️ {cartPieces} pc(s) already in the cart</p>
                  )}
                  <div className="flex gap-3 items-center">
                    <div className="flex items-center border border-stone-300 rounded-xl bg-[#f9f6f0] px-2 py-1 shrink-0">
                      <button 
                        type="button"
                        onClick={() => setProductModal({ ...productModal, quantity: Math.max(1, parseInt(productModal.quantity || 1) - 1) })}
                        className="w-8 h-10 flex items-center justify-center font-black text-lg text-stone-600 hover:text-stone-900"
                      >
                        -
                      </button>
                      <input 
                        type="number" min="1" required 
                        value={productModal.quantity} 
                        onChange={(e) => setProductModal({ ...productModal, quantity: e.target.value })}
                        className="w-12 text-center font-black text-lg bg-transparent focus:outline-none text-stone-900"
                      />
                      <button 
                        type="button"
                        onClick={() => setProductModal({ ...productModal, quantity: parseInt(productModal.quantity || 0) + 1 })}
                        className="w-8 h-10 flex items-center justify-center font-black text-lg text-stone-600 hover:text-stone-900"
                      >
                        +
                      </button>
                    </div>

                    {productModal.mode === 'sell' ? (
                      <div className="flex-1 flex gap-2">
                        <button
                          type="button" onClick={() => addToSale(false)}
                          className="flex-1 bg-white hover:bg-pink-50 text-pink-600 border-2 border-pink-500 font-black py-3 px-3 rounded-xl text-sm flex items-center justify-center gap-1.5 transition active:scale-95"
                        >
                          <span>➕</span> Add to Cart
                        </button>
                        <button
                          type="button" onClick={() => addToSale(true)}
                          className="flex-1 bg-pink-500 hover:bg-pink-600 text-white font-black py-3 px-3 rounded-xl shadow-lg shadow-pink-500/30 text-sm flex items-center justify-center gap-1.5 transition active:scale-95"
                        >
                          <span>🌸</span> Checkout
                        </button>
                      </div>
                    ) : (
                      <button 
                        onClick={handleRestockSubmit}
                        className="flex-1 bg-[#eae4dc] hover:bg-[#ded6cc] text-stone-900 font-black py-3.5 px-6 rounded-xl shadow-md text-base flex items-center justify-center gap-2 transition active:scale-95 border border-[#c2b29a]"
                      >
                        <span>📦</span> Add to Stock
                      </button>
                    )}
                  </div>

                </div>
              </div>

              <div className="mt-8 pt-4 border-t border-stone-100 flex justify-between items-center text-xs text-stone-400 font-semibold">
                <span>
                  {productModal.garment.underlying_garments 
                    ? `MERGED: ${productModal.garment.underlying_garments.length} Batches`
                    : `BATCH: ${productModal.garment.batch_name || 'Uncategorized'}`}
                </span>
                {!isStaff && !productModal.garment.underlying_garments && (
                  <button 
                    type="button"
                    onClick={() => openEditModal(productModal.garment)}
                    className="text-amber-600 hover:text-amber-700 font-extrabold flex items-center gap-1 bg-amber-50 px-3 py-1.5 rounded-lg border border-amber-200 transition"
                  >
                    <span>✏️</span> Edit Style Details
                  </button>
                )}
              </div>
            </div>

          </div>
        </div>
      )}

      {/* ========================================== */}
      {/* ADD BATCH WIZARD MODAL                     */}
      {/* ========================================== */}
      {showAddBatchModal && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 z-50 animate-fade-in">
          <div className="bg-white rounded-3xl max-w-4xl w-full p-6 shadow-2xl overflow-hidden flex flex-col border border-stone-200 max-h-[90vh]">
            <div className="flex justify-between items-center border-b pb-4 mb-4 border-stone-100 shrink-0">
              <div>
                <h2 className="text-xl font-black text-stone-900">📦 Import New Batch</h2>
                <p className="text-stone-500 text-xs mt-1">Upload multiple garment styles at once and group them into a single batch.</p>
              </div>
              <button onClick={() => setShowAddBatchModal(false)} className="text-stone-400 hover:text-stone-600 font-bold text-xl">&times;</button>
            </div>
            
            <form onSubmit={handleCreateBatch} className="overflow-y-auto pr-2 flex-1 space-y-6 pb-6">
              <div className="bg-[#f2ece4] p-4 rounded-xl border border-stone-300 shadow-sm md:sticky md:top-0 z-10">
                <label className="block text-xs font-black text-stone-700 uppercase tracking-wider mb-2">Assign Batch Name</label>
                <input 
                  type="text" required placeholder="e.g. Batch #1 (Summer Collection)" 
                  value={newBatch.batch_name}
                  onChange={(e) => {
                    const name = e.target.value;
                    // Adding to an existing batch starts from that batch's current status.
                    const exists = (garments || []).some(g => String(g?.batch_name || 'Uncategorized') === name);
                    setNewBatch({ ...newBatch, batch_name: name, ...(exists ? { batch_status: batchStatusOf(name) } : {}) });
                  }}
                  className="w-full border border-stone-300 rounded-lg p-3 text-base font-bold focus:ring-2 focus:ring-pink-500 focus:outline-none bg-white shadow-inner"
                />
                <label className="block text-xs font-black text-stone-700 uppercase tracking-wider mt-3 mb-2">Batch Status</label>
                <div className="grid grid-cols-2 gap-2">
                  {['On-hand', 'Pre-order'].map(opt => (
                    <button
                      key={`new-batch-status-${opt}`} type="button"
                      onClick={() => setNewBatch({ ...newBatch, batch_status: opt })}
                      className={`py-2 rounded-lg text-xs font-black uppercase tracking-wider border transition ${
                        (newBatch.batch_status || 'On-hand') === opt ? (opt === 'Pre-order' ? 'bg-pink-600 text-white border-pink-600' : 'bg-emerald-600 text-white border-emerald-600') : 'bg-white text-stone-600 border-stone-300 hover:bg-stone-100'
                      }`}
                    >
                      {opt === 'Pre-order' ? 'Pre-order' : '📦 On-hand'}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-4">
                <span className="block text-xs font-black text-stone-500 uppercase tracking-widest border-b border-stone-200 pb-2">Styles Included in this Batch:</span>
                
                {newBatch.styles.map((style, index) => (
                  <div key={style.id} className="bg-white p-5 rounded-2xl border border-stone-200 shadow-sm relative group">
                    {newBatch.styles.length > 1 && (
                      <button 
                        type="button" 
                        onClick={() => removeStyleFromBatch(index)}
                        className="absolute -top-3 -right-3 bg-red-100 text-red-600 hover:bg-red-500 hover:text-white w-8 h-8 rounded-full font-black shadow-md transition"
                        title="Remove style from batch"
                      >
                        ✖
                      </button>
                    )}
                    
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <div>
                        <label className="block text-[10px] font-bold text-stone-600 uppercase mb-1">Style Name</label>
                        <input 
                          type="text" required placeholder="e.g. Pink Silk Dress" 
                          list={`garment-names-${index}`}
                          value={style.name} 
                          onChange={(e) => {
                            const val = e.target.value;
                            handleBatchStyleChange(index, 'name', val);
                            autofillStyleFromName(index, val);
                          }}
                          onBlur={(e) => autofillStyleFromName(index, e.target.value)}
                          className="w-full border border-stone-300 rounded-lg p-2 text-sm font-bold focus:ring-2 focus:ring-pink-500 focus:outline-none bg-[#f9f6f0]"
                        />
                        <datalist id={`garment-names-${index}`}>
                          {uniqueGarmentNames.map((name, i) => (
                            <option key={`opt-${i}`} value={name} />
                          ))}
                        </datalist>
                      </div>

                      <div>
                        <label className="block text-[10px] font-bold text-stone-600 uppercase mb-1">Photo (Optional)</label>
                        <PhotoCropper
                          file={style.image}
                          currentUrl={findPhotoForStyle(style.name, style.color)}
                          previewName={style.name}
                          previewPrice={style.selling_price}
                          onChange={(f) => handleBatchStyleChange(index, 'image', f)}
                        />
                      </div>
                    </div>

                    <div className="mt-3">
                      <ExtraPhotosPicker
                        files={style.extra_photos || []}
                        room={MAX_EXTRA_PHOTOS - parseSafeArray(findBatchGarment(style, newBatch.batch_name)?.photos).length}
                        previewName={style.name} previewPrice={style.selling_price}
                        onChange={(files) => handleBatchStyleChange(index, 'extra_photos', files)}
                      />
                    </div>

                    <div className="grid grid-cols-2 gap-4 mt-3">
                      <div>
                        <label className="block text-[10px] font-bold text-stone-600 uppercase mb-1">Category</label>
                        <input 
                          type="text" placeholder="e.g. Tops, Dresses..." 
                          list={`batch-category-list-${index}`}
                          value={style.category} onChange={(e) => handleBatchStyleChange(index, 'category', e.target.value)}
                          className="w-full border border-stone-300 rounded-lg p-2 text-sm font-bold focus:ring-2 focus:ring-pink-500 focus:outline-none bg-[#f9f6f0]"
                        />
                        <datalist id={`batch-category-list-${index}`}>
                          {categories.filter(c => c !== 'All' && c !== 'Uncategorized').map(cat => (
                            <option key={`cat-${cat}`} value={cat} />
                          ))}
                        </datalist>
                      </div>
                      <div>
                        <label className="block text-[10px] font-bold text-stone-600 uppercase mb-1">Color (Optional)</label>
                        <input 
                          type="text" placeholder="e.g. Rose Pink" 
                          value={style.color} onChange={(e) => handleBatchStyleChange(index, 'color', e.target.value)}
                          className="w-full border border-stone-300 rounded-lg p-2 text-sm font-bold focus:ring-2 focus:ring-pink-500 focus:outline-none bg-[#f9f6f0]"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-4 mt-3">
                      <CostPriceField small vnd placeholder="350" item={style} onChange={(changes) => handleBatchStyleFields(index, changes)} />
                      <div>
                        <label className="block text-[10px] font-bold text-stone-600 uppercase mb-1">Selling Price (₱)</label>
                        <input 
                          type="number" step="0.01" required placeholder="799" 
                          value={style.selling_price} onChange={(e) => handleBatchStyleChange(index, 'selling_price', e.target.value)}
                          className="w-full border border-stone-300 rounded-lg p-2 text-sm font-bold focus:ring-2 focus:ring-pink-500 focus:outline-none bg-[#f9f6f0]"
                        />
                      </div>
                    </div>

                    <div className="mt-3">
                      <label className="block text-[10px] font-bold text-stone-600 uppercase mb-2">Initial Stock Count by Size</label>
                      <div className="grid grid-cols-4 gap-2 bg-[#f9f6f0] p-2.5 rounded-xl border border-stone-200">
                        {['S', 'M', 'L', 'XL'].map((sizeLabel) => (
                          <div key={sizeLabel} className="text-center">
                            <span className="block font-extrabold text-[10px] text-stone-500 mb-1">{displaySize(sizeLabel)}</span>
                            <input 
                              type="number" min="0" placeholder="0" 
                              value={style.sizes[sizeLabel]} 
                              onChange={(e) => handleBatchSizeChange(index, sizeLabel, e.target.value)}
                              className="w-full border border-stone-300 rounded-lg p-1.5 text-center font-black text-sm bg-white focus:ring-2 focus:ring-pink-500 focus:outline-none"
                            />
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                ))}

                <button 
                  type="button" 
                  onClick={addStyleToBatch}
                  className="w-full bg-[#f2ece4] hover:bg-[#eae4dc] text-stone-700 font-black py-4 rounded-2xl border-2 border-dashed border-stone-300 transition shadow-sm flex items-center justify-center gap-2"
                >
                  <span className="text-xl leading-none">+</span> Add Another Style to this Batch
                </button>
              </div>

              <div className="flex justify-end gap-3 pt-4 border-t border-stone-200 shrink-0 sticky bottom-0 bg-white p-3 rounded-xl shadow-up">
                <button type="button" onClick={() => setShowAddBatchModal(false)} className="px-5 py-2.5 rounded-xl text-sm font-bold text-stone-600 hover:bg-stone-100 transition">Cancel</button>
                <button type="submit" disabled={batchSaving} className="bg-stone-900 hover:bg-black text-white font-black px-8 py-2.5 rounded-xl shadow-lg transition disabled:opacity-60 disabled:cursor-not-allowed">{batchSaving ? 'Saving…' : 'Save Entire Batch'}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showEditModal && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 z-50 animate-fade-in">
          <div className="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl overflow-hidden border border-stone-200 max-h-[90vh] flex flex-col">
            <div className="flex justify-between items-center border-b pb-4 mb-4 border-stone-100 shrink-0">
              <h2 className="text-xl font-black text-stone-900 flex items-center gap-2"><span>✏️</span> Edit Style Details</h2>
              <button onClick={() => setShowEditModal(false)} className="text-stone-400 hover:text-stone-600 font-bold text-xl">&times;</button>
            </div>
            
            <form onSubmit={handleUpdateGarment} className="space-y-4 overflow-y-auto pr-1">
              <div className="bg-[#f2ece4] p-3 rounded-xl border border-stone-300">
                <label className="block text-xs font-bold text-stone-600 uppercase mb-1">Batch Assignment</label>
                <input 
                  type="text" required 
                  value={editGarment.batch_name} onChange={(e) => setEditGarment({...editGarment, batch_name: e.target.value})}
                  className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-bold focus:ring-2 focus:ring-amber-500 focus:outline-none bg-white"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-stone-600 uppercase mb-1">Style Name</label>
                <input 
                  type="text" required 
                  value={editGarment.name} onChange={(e) => setEditGarment({...editGarment, name: e.target.value})}
                  className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-bold focus:ring-2 focus:ring-amber-500 focus:outline-none bg-[#f9f6f0]"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-stone-600 uppercase mb-1">Description <span className="normal-case text-stone-400">(shown to customers; shared by every colour and batch of this style)</span></label>
                <textarea
                  rows={3} maxLength={1000} placeholder="e.g. Lightweight linen, relaxed fit, perfect for the beach."
                  value={editGarment.description || ''} onChange={(e) => setEditGarment({...editGarment, description: e.target.value})}
                  className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-bold focus:ring-2 focus:ring-amber-500 focus:outline-none bg-[#f9f6f0]"
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-bold text-stone-600 uppercase mb-1">Category</label>
                  <input 
                    type="text" placeholder="e.g. Tops" 
                    list="edit-category-list"
                    value={editGarment.category} onChange={(e) => setEditGarment({...editGarment, category: e.target.value})}
                    className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-bold focus:ring-2 focus:ring-amber-500 focus:outline-none bg-[#f9f6f0]"
                  />
                  <datalist id="edit-category-list">
                    {categories.filter(c => c !== 'All' && c !== 'Uncategorized').map(cat => (
                      <option key={`edit-cat-${cat}`} value={cat} />
                    ))}
                  </datalist>
                </div>
                <div>
                  <label className="block text-xs font-bold text-stone-600 uppercase mb-1">Color (Optional)</label>
                  <input 
                    type="text" placeholder="e.g. Pink" 
                    value={editGarment.color} onChange={(e) => setEditGarment({...editGarment, color: e.target.value})}
                    className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-bold focus:ring-2 focus:ring-amber-500 focus:outline-none bg-[#f9f6f0]"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-stone-600 uppercase mb-1">Change Photo (Optional)</label>
                <PhotoCropper
                  file={editGarment.image}
                  currentUrl={editGarment.previewUrl}
                  previewName={editGarment.name}
                  previewPrice={editGarment.selling_price}
                  accent="amber"
                  onChange={(f) => setEditGarment({ ...editGarment, image: f })}
                />
              </div>

              <div>
                <div className="flex justify-between items-center mb-1">
                  <label className="block text-xs font-bold text-stone-600 uppercase">More Photos (Optional)</label>
                  <span className="text-[10px] font-bold text-stone-400">{(editGarment.photos || []).length} / {MAX_EXTRA_PHOTOS}</span>
                </div>
                <p className="text-[11px] text-stone-500 mb-2">Extra angles or details. Customers can swipe through them. Saved as soon as you add or remove one.</p>
                <div className="grid grid-cols-4 gap-2">
                  {(editGarment.photos || []).map(ph => (
                    <div key={`xp-${ph.id}`} className="relative aspect-square rounded-lg overflow-hidden border border-stone-200 bg-[#f2ece4]">
                      <img src={ph.image} alt="Extra" className="w-full h-full object-cover" />
                      <button type="button" onClick={() => handleDeleteExtraPhoto(ph.id)} className="absolute top-1 right-1 w-6 h-6 rounded-full bg-white/90 hover:bg-white text-rose-600 font-black text-sm leading-none shadow" title="Remove photo">&times;</button>
                    </div>
                  ))}
                  {(editGarment.photos || []).length < MAX_EXTRA_PHOTOS && extraQueue.files.length === 0 && (
                    <label className={`aspect-square rounded-lg border-2 border-dashed border-stone-300 flex flex-col items-center justify-center text-stone-500 text-[11px] font-black transition ${photoUploading ? 'opacity-60 cursor-wait' : 'cursor-pointer hover:border-amber-500 hover:text-amber-600'}`}>
                      <span className="text-xl leading-none">{photoUploading ? '⏳' : '＋'}</span>
                      {photoUploading ? 'Uploading…' : 'Add photos'}
                      <input type="file" accept="image/*" multiple disabled={photoUploading} className="hidden" onChange={(e) => { handleAddExtraPhotos(e.target.files); e.target.value = ''; }} />
                    </label>
                  )}
                </div>
                {extraQueue.files.length > 0 && (
                  <div className="mt-2">
                    <FileCropEditor
                      file={extraQueue.files[0]} accent="amber" previewName={editGarment.name} previewPrice={editGarment.selling_price}
                      title={extraQueue.total > 1 ? `Photo ${extraQueue.total - extraQueue.files.length + 1} of ${extraQueue.total}` : ''}
                      cancelLabel="Skip" onApply={handleSaveExtraPhoto} onCancel={nextExtraPhoto}
                    />
                  </div>
                )}
              </div>

              <div className="grid grid-cols-2 gap-4">
                <CostPriceField item={editGarment} ring="focus:ring-amber-500" onChange={(changes) => setEditGarment({ ...editGarment, ...changes })} />
                <div>
                  <label className="block text-xs font-bold text-stone-600 uppercase mb-1">Selling Price (₱)</label>
                  <input 
                    type="number" step="0.01" required 
                    value={editGarment.selling_price} onChange={(e) => setEditGarment({...editGarment, selling_price: e.target.value})}
                    className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-bold focus:ring-2 focus:ring-amber-500 focus:outline-none bg-[#f9f6f0]"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-stone-600 uppercase mb-2">Update Size Stock Counts</label>
                <div className="grid grid-cols-4 gap-2 bg-[#f2ece4] p-3 rounded-xl border border-stone-300">
                  {['S', 'M', 'L', 'XL'].map((size) => (
                    <div key={`edit-sz-${size}`} className="text-center">
                      <span className="block font-extrabold text-xs text-stone-500 mb-1">{displaySize(size)}</span>
                      <input 
                        type="number" min="0" 
                        value={editGarment.sizes[size]} 
                        onChange={(e) => setEditGarment({
                          ...editGarment, 
                          sizes: { ...editGarment.sizes, [size]: e.target.value }
                        })}
                        className="w-full border border-stone-300 rounded-lg p-2 text-center font-black text-sm bg-white focus:ring-2 focus:ring-amber-500 focus:outline-none"
                      />
                    </div>
                  ))}
                </div>
              </div>

              <div className="flex justify-between items-center pt-4 border-t border-stone-100 mt-6 shrink-0">
                <button 
                  type="button" 
                  onClick={() => handleDeleteGarment(editGarment.id)}
                  className="bg-red-50 hover:bg-red-100 text-red-600 border border-red-200 font-extrabold px-3.5 py-2.5 rounded-xl text-xs transition flex items-center gap-1.5"
                >
                  <span>🗑️</span> Delete
                </button>
                
                <div className="flex gap-2">
                  <button type="button" onClick={() => setShowEditModal(false)} className="px-3 py-2 rounded-lg text-sm font-semibold text-stone-600 hover:bg-stone-100">Cancel</button>
                  <button type="submit" className="bg-amber-500 hover:bg-amber-600 text-white font-extrabold px-5 py-2.5 rounded-xl shadow text-sm transition">Update</button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {showExpenseModal && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 z-50 animate-fade-in">
          <div className="bg-white rounded-3xl max-w-sm w-full p-6 shadow-2xl overflow-hidden max-h-[90vh] flex flex-col border border-stone-200">
            <div className="flex justify-between items-center border-b pb-3 mb-4 border-stone-100 shrink-0">
              <h2 className="text-lg font-black text-stone-900 flex items-center gap-2"><span>📈</span> Record Batch Expense</h2>
              <button onClick={() => setShowExpenseModal(false)} className="text-stone-400 hover:text-stone-600 font-bold text-xl">&times;</button>
            </div>

            <form onSubmit={handleCreateExpense} className="space-y-4 overflow-y-auto pr-1 flex-1">
              <div>
                <label className="block text-xs font-bold text-stone-600 uppercase mb-1">Expense / Batch Title</label>
                <input 
                  type="text" required placeholder="e.g. Batch #1 Arrival Costs" 
                  value={newExpense.title} onChange={(e) => setNewExpense({...newExpense, title: e.target.value})}
                  className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-bold focus:ring-2 focus:ring-pink-500 focus:outline-none bg-[#f9f6f0]"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-stone-600 uppercase mb-1">Date Incurred</label>
                <input
                  type="date" required
                  value={newExpense.date} onChange={(e) => setNewExpense({...newExpense, date: e.target.value})}
                  className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-bold text-stone-800 focus:ring-2 focus:ring-pink-500 focus:outline-none bg-[#f9f6f0]"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-stone-600 uppercase mb-1">Attribute to Batch (Optional)</label>
                <select
                  value={newExpense.batch_name || ''} onChange={(e) => setNewExpense({...newExpense, batch_name: e.target.value})}
                  className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-bold focus:ring-2 focus:ring-pink-500 focus:outline-none bg-[#f9f6f0]"
                >
                  <option value="">-- General / Not Batch-Specific --</option>
                  {Array.from(new Set((garments || []).map(g => String(g?.batch_name || 'Uncategorized'))))
                    .filter(b => b !== 'Uncategorized' && b.trim() !== '')
                    .sort()
                    .map(batch => (
                      <option key={`new-exp-batch-${batch}`} value={batch}>{batch}</option>
                    ))}
                </select>
              </div>

              <div className="bg-[#f2ece4] p-3.5 rounded-xl border border-stone-300">
                <div className="flex justify-between items-center mb-2">
                  <span className="text-xs font-extrabold text-stone-700 uppercase">Cost Calculation Mode</span>
                  <button
                    type="button"
                    onClick={() => setNewExpense({ ...newExpense, isDetailed: !newExpense.isDetailed })}
                    className="text-xs font-bold text-pink-700 bg-pink-100 hover:bg-pink-200 px-2.5 py-1 rounded-md transition"
                  >
                    {newExpense.isDetailed ? 'Switch to Lump Sum' : '📝 Add Itemized Breakdown'}
                  </button>
                </div>

                {newExpense.isDetailed ? (
                  <div className="space-y-2.5 pt-2 border-t border-stone-300">
                    <span className="text-[11px] font-bold text-stone-500 block">Itemized Cost Lines (Auto-calculates total):</span>
                    {newExpense.breakdown.map((item, idx) => (
                      <div key={`n-bd-${idx}`} className="flex gap-2 items-center">
                        <input
                          type="text" placeholder="e.g. Freight Shipping" required
                          value={item.name} onChange={(e) => handleBreakdownChange(idx, 'name', e.target.value)}
                          className="flex-1 border border-stone-300 rounded-lg p-2 text-xs font-bold bg-white focus:ring-2 focus:ring-pink-500 focus:outline-none"
                        />
                        <input
                          type="number" step="0.01" min="0" placeholder="₱0.00" required
                          value={item.cost} onChange={(e) => handleBreakdownChange(idx, 'cost', e.target.value)}
                          className="w-24 border border-stone-300 rounded-lg p-2 text-xs font-black text-rose-600 bg-white text-right focus:ring-2 focus:ring-pink-500 focus:outline-none"
                        />
                        {newExpense.breakdown.length > 1 && (
                          <button type="button" onClick={() => removeBreakdownRow(idx)} className="text-rose-500 hover:text-rose-700 font-bold text-base px-1" title="Remove line">✖</button>
                        )}
                      </div>
                    ))}
                    <button
                      type="button" onClick={addBreakdownRow}
                      className="w-full bg-white hover:bg-stone-100 text-stone-700 font-extrabold text-xs py-2 rounded-lg border border-stone-300 mt-1 transition shadow-2xs"
                    >
                      + Add Another Cost Line
                    </button>
                  </div>
                ) : (
                  <p className="text-xs text-stone-500 font-medium">Currently inputting a simple lump-sum total below. Switch to detailed mode if you want to track shipping, trims, or customs individually.</p>
                )}
              </div>

              <div>
                <label className="block text-xs font-bold text-stone-600 uppercase mb-1">
                  {newExpense.isDetailed ? 'Total Calculated Amount (₱)' : 'Total Cost Amount (₱)'}
                </label>
                <input 
                  type="number" step="0.01" required placeholder="1500.00" 
                  value={newExpense.amount} 
                  onChange={(e) => !newExpense.isDetailed && setNewExpense({...newExpense, amount: e.target.value})}
                  readOnly={newExpense.isDetailed}
                  className={`w-full border border-stone-300 rounded-lg p-2.5 text-lg font-black text-rose-600 focus:outline-none ${
                    newExpense.isDetailed ? 'bg-stone-200 cursor-not-allowed opacity-80' : 'focus:ring-2 focus:ring-pink-500 bg-[#f9f6f0]'
                  }`}
                />
              </div>

              <div className="flex justify-end gap-2 pt-4 border-t border-stone-100 mt-4 shrink-0">
                <button type="button" onClick={() => setShowExpenseModal(false)} className="px-4 py-2 rounded-lg text-sm font-semibold text-stone-600 hover:bg-stone-100">Cancel</button>
                <button type="submit" className="bg-pink-600 hover:bg-pink-700 text-white font-extrabold px-5 py-2.5 rounded-xl shadow text-sm transition">Save Expense</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showEditExpenseModal && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 z-50 animate-fade-in">
          <div className="bg-white rounded-3xl max-w-sm w-full p-6 shadow-2xl overflow-hidden max-h-[90vh] flex flex-col border border-stone-200">
            <div className="flex justify-between items-center border-b pb-3 mb-4 border-stone-100 shrink-0">
              <h2 className="text-lg font-black text-stone-900 flex items-center gap-2"><span>✏️</span> Edit Batch Expense</h2>
              <button onClick={() => setShowEditExpenseModal(false)} className="text-stone-400 hover:text-stone-600 font-bold text-xl">&times;</button>
            </div>

            <form onSubmit={handleUpdateExpense} className="space-y-4 overflow-y-auto pr-1 flex-1">
              <div>
                <label className="block text-xs font-bold text-stone-600 uppercase mb-1">Expense / Batch Title</label>
                <input 
                  type="text" required 
                  value={editExpense.title} onChange={(e) => setEditExpense({...editExpense, title: e.target.value})}
                  className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-bold focus:ring-2 focus:ring-amber-500 focus:outline-none bg-[#f9f6f0]"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-stone-600 uppercase mb-1">Date Incurred</label>
                <input
                  type="date" required
                  value={editExpense.date} onChange={(e) => setEditExpense({...editExpense, date: e.target.value})}
                  className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-bold text-stone-800 focus:ring-2 focus:ring-amber-500 focus:outline-none bg-[#f9f6f0]"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-stone-600 uppercase mb-1">Attribute to Batch (Optional)</label>
                <select
                  value={editExpense.batch_name || ''} onChange={(e) => setEditExpense({...editExpense, batch_name: e.target.value})}
                  className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-bold focus:ring-2 focus:ring-amber-500 focus:outline-none bg-[#f9f6f0]"
                >
                  <option value="">-- General / Not Batch-Specific --</option>
                  {Array.from(new Set((garments || []).map(g => String(g?.batch_name || 'Uncategorized'))))
                    .filter(b => b !== 'Uncategorized' && b.trim() !== '')
                    .sort()
                    .map(batch => (
                      <option key={`edit-exp-batch-${batch}`} value={batch}>{batch}</option>
                    ))}
                </select>
              </div>

              <div className="bg-[#f2ece4] p-3.5 rounded-xl border border-stone-300">
                <div className="flex justify-between items-center mb-2">
                  <span className="text-xs font-extrabold text-stone-700 uppercase">Cost Calculation Mode</span>
                  <button
                    type="button"
                    onClick={() => setEditExpense({ ...editExpense, isDetailed: !editExpense.isDetailed })}
                    className="text-xs font-bold text-amber-700 bg-amber-100 hover:bg-amber-200 px-2.5 py-1 rounded-md transition"
                  >
                    {editExpense.isDetailed ? 'Switch to Lump Sum' : '📝 Add Itemized Breakdown'}
                  </button>
                </div>

                {editExpense.isDetailed ? (
                  <div className="space-y-2.5 pt-2 border-t border-stone-300">
                    <span className="text-[11px] font-bold text-stone-500 block">Itemized Cost Lines (Auto-calculates total):</span>
                    {editExpense.breakdown.map((item, idx) => (
                      <div key={`e-bd-${idx}`} className="flex gap-2 items-center">
                        <input
                          type="text" placeholder="e.g. Freight Shipping" required
                          value={item.name} onChange={(e) => handleEditBreakdownChange(idx, 'name', e.target.value)}
                          className="flex-1 border border-stone-300 rounded-lg p-2 text-xs font-bold bg-white focus:ring-2 focus:ring-amber-500 focus:outline-none"
                        />
                        <input
                          type="number" step="0.01" min="0" placeholder="₱0.00" required
                          value={item.cost} onChange={(e) => handleEditBreakdownChange(idx, 'cost', e.target.value)}
                          className="w-24 border border-stone-300 rounded-lg p-2 text-xs font-black text-rose-600 bg-white text-right focus:ring-2 focus:ring-amber-500 focus:outline-none"
                        />
                        {editExpense.breakdown.length > 1 && (
                          <button type="button" onClick={() => removeEditBreakdownRow(idx)} className="text-rose-500 hover:text-rose-700 font-bold text-base px-1" title="Remove line">✖</button>
                        )}
                      </div>
                    ))}
                    <button
                      type="button" onClick={addEditBreakdownRow}
                      className="w-full bg-white hover:bg-stone-100 text-stone-700 font-extrabold text-xs py-2 rounded-lg border border-stone-300 mt-1 transition shadow-2xs"
                    >
                      + Add Another Cost Line
                    </button>
                  </div>
                ) : (
                  <p className="text-xs text-stone-500 font-medium">Currently inputting a simple lump-sum total below. Switch to detailed mode if you want to edit itemized fees individually.</p>
                )}
              </div>

              <div>
                <label className="block text-xs font-bold text-stone-600 uppercase mb-1">
                  {editExpense.isDetailed ? 'Total Calculated Amount (₱)' : 'Total Cost Amount (₱)'}
                </label>
                <input 
                  type="number" step="0.01" required 
                  value={editExpense.amount} 
                  onChange={(e) => !editExpense.isDetailed && setEditExpense({...editExpense, amount: e.target.value})}
                  readOnly={editExpense.isDetailed}
                  className={`w-full border border-stone-300 rounded-lg p-2.5 text-lg font-black text-rose-600 focus:outline-none ${
                    editExpense.isDetailed ? 'bg-stone-200 cursor-not-allowed opacity-80' : 'focus:ring-2 focus:ring-amber-500 bg-[#f9f6f0]'
                  }`}
                />
              </div>

              <div className="flex justify-between items-center pt-4 border-t border-stone-100 mt-4 shrink-0">
                <button 
                  type="button" 
                  onClick={() => handleDeleteExpense(editExpense.id)}
                  className="bg-red-50 hover:bg-red-100 text-red-600 border border-red-200 font-extrabold px-3.5 py-2.5 rounded-xl text-xs transition flex items-center gap-1.5"
                >
                  <span>🗑️</span> Delete
                </button>

                <div className="flex gap-2">
                  <button type="button" onClick={() => setShowEditExpenseModal(false)} className="px-3 py-2 rounded-lg text-sm font-semibold text-stone-600 hover:bg-stone-100">Cancel</button>
                  <button type="submit" className="bg-amber-500 hover:bg-amber-600 text-white font-extrabold px-5 py-2.5 rounded-xl shadow text-sm transition">Update</button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* PRE-ORDER MODALS */}
      {showPreOrderModal && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 z-50 animate-fade-in">
          <div className="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl overflow-hidden border border-stone-200 max-h-[95vh] flex flex-col">
            <div className="flex justify-between items-center border-b pb-3 mb-4 border-stone-100 shrink-0">
              <h2 className="text-lg font-black text-stone-900 flex items-center gap-2"><span>📝</span> Add Pre-Order</h2>
              <button onClick={() => setShowPreOrderModal(false)} className="text-stone-400 hover:text-stone-600 font-bold text-xl">&times;</button>
            </div>

            <form onSubmit={handleCreatePreOrder} className="space-y-4 overflow-y-auto pr-1 flex-1">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[10px] font-bold text-stone-600 uppercase mb-1">Customer Name (Buyer)</label>
                  <input 
                    type="text" required placeholder="e.g. Dill Doe" 
                    value={newPreOrder.customer_name || ''} onChange={(e) => setNewPreOrder({...newPreOrder, customer_name: e.target.value})}
                    className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-bold focus:ring-2 focus:ring-pink-500 focus:outline-none bg-[#f9f6f0]"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-bold text-stone-600 uppercase mb-1">Recipient Name</label>
                  <input 
                    type="text" placeholder="Optional" 
                    value={newPreOrder.recipient_name || ''} onChange={(e) => setNewPreOrder({...newPreOrder, recipient_name: e.target.value})}
                    className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-bold focus:ring-2 focus:ring-pink-500 focus:outline-none bg-[#f9f6f0]"
                  />
                </div>
              </div>
              
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[10px] font-bold text-stone-600 uppercase mb-1">Contact Number</label>
                  <input 
                    type="text" placeholder="Optional" 
                    value={newPreOrder.contact_number || ''} onChange={(e) => setNewPreOrder({...newPreOrder, contact_number: e.target.value})}
                    className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-bold focus:ring-2 focus:ring-pink-500 focus:outline-none bg-[#f9f6f0]"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-bold text-stone-600 uppercase mb-1">Delivery Address</label>
                  <input 
                    type="text" placeholder="Optional" 
                    value={newPreOrder.address || ''} onChange={(e) => setNewPreOrder({...newPreOrder, address: e.target.value})}
                    className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-bold focus:ring-2 focus:ring-pink-500 focus:outline-none bg-[#f9f6f0]"
                  />
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-xs font-bold text-stone-600 uppercase">Items</label>
                  <button type="button" onClick={addNewPreOrderItemRow} className="text-[10px] font-black text-pink-600 hover:text-pink-700 uppercase">+ Add Item</button>
                </div>
                <div className="space-y-2">
                  {newPreOrder.items.map((it, idx) => (
                    <div key={`new-po-item-${idx}`} className="bg-[#f9f6f0] p-3 rounded-xl border border-stone-200 space-y-2">
                      <div className="flex items-center gap-2">
                        <select
                          required
                          value={it.item_name}
                          onChange={(e) => updateNewPreOrderItem(idx, 'item_name', e.target.value)}
                          className="flex-1 border border-stone-300 rounded-lg p-2 text-sm font-bold focus:ring-2 focus:ring-pink-500 focus:outline-none bg-white"
                        >
                          <option value="" disabled>-- Select a Style --</option>
                          {preOrderStyleNames.map(name => (
                            <option key={`po-opt-${idx}-${name}`} value={name}>{name}</option>
                          ))}
                        </select>
                        {newPreOrder.items.length > 1 && (
                          <button type="button" onClick={() => removeNewPreOrderItemRow(idx)} className="text-rose-500 hover:text-rose-700 font-black text-lg leading-none px-1" title="Remove item">&times;</button>
                        )}
                      </div>
                      <div className="grid grid-cols-3 gap-2">
                        <select
                          required
                          value={it.size || ''}
                          onChange={(e) => updateNewPreOrderItem(idx, 'size', e.target.value)}
                          disabled={!styleVariant(it.item_name, it.color)}
                          className="border border-stone-300 rounded-lg p-2 text-xs font-bold focus:ring-2 focus:ring-pink-500 focus:outline-none bg-white"
                        >
                          <option value="" disabled>Size</option>
                          {parseSafeArray(styleVariant(it.item_name, it.color)?.sizes).map(s => (
                            <option key={`po-sz-${idx}-${s?.size}`} value={s?.size} disabled={s?.quantity <= 0}>
                              {displaySize(s?.size)} {s?.quantity <= 0 ? '(Out)' : ''}
                            </option>
                          ))}
                        </select>
                        <select
                          // "No color" has an empty value, which a required select treats as unanswered,
                          // so a colour is only required when the style has no colourless version.
                          required={!styleVariants(it.item_name).some(v => normColorKey(v?.color) === '')}
                          value={it.color || ''}
                          onChange={(e) => updateNewPreOrderItem(idx, 'color', e.target.value)}
                          disabled={!it.item_name}
                          className="border border-stone-300 rounded-lg p-2 text-xs font-bold focus:ring-2 focus:ring-pink-500 focus:outline-none bg-white"
                        >
                          {(() => {
                            const variants = styleVariants(it.item_name);
                            const hasPlain = variants.some(v => normColorKey(v?.color) === '');
                            const colors = variants.map(v => String(v?.color || '')).filter(c => normColorKey(c) !== '');
                            // A colour typed on an older pre-order that no longer matches a variant stays selectable.
                            if (it.color && normColorKey(it.color) !== '' && !colors.includes(it.color)) colors.push(it.color);
                            return [
                              <option key="plain" value="" disabled={!hasPlain}>{hasPlain ? 'No color' : 'Color'}</option>,
                              ...colors.map(c => <option key={`po-clr-${idx}-${c}`} value={c}>{c}</option>)
                            ];
                          })()}
                        </select>
                        <input
                          type="number" min="1" placeholder="Qty" required
                          value={it.quantity} onChange={(e) => updateNewPreOrderItem(idx, 'quantity', e.target.value)}
                          className="border border-stone-300 rounded-lg p-2 text-xs font-bold focus:ring-2 focus:ring-pink-500 focus:outline-none bg-white"
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* PAYMENT SECTION */}
              <div className="bg-white p-4 rounded-xl border border-stone-300 mt-2">
                <div className="grid grid-cols-2 gap-3 mb-3">
                  <div>
                    <label className="block text-[10px] font-bold text-stone-600 uppercase mb-1">Price (₱)</label>
                    <input 
                      type="number" step="0.01" min="0" placeholder="0.00" required
                      value={newPreOrder.price} 
                      onChange={(e) => {
                        setNewPreOrder(withPreOrderBalance({...newPreOrder, price: e.target.value}));
                      }}
                      className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-black text-stone-800 focus:ring-2 focus:ring-pink-500 focus:outline-none bg-[#f9f6f0]"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-bold text-stone-600 uppercase mb-1">Down Payment (₱)</label>
                    <input 
                      type="number" step="0.01" min="0" placeholder="0.00" required
                      value={newPreOrder.down_payment} 
                      onChange={(e) => {
                        setNewPreOrder(withPreOrderBalance({...newPreOrder, down_payment: e.target.value}));
                      }}
                      className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-black text-emerald-600 focus:ring-2 focus:ring-pink-500 focus:outline-none bg-[#f9f6f0]"
                    />
                  </div>
                </div>

                <div className="mb-3">
                  <label className="block text-[10px] font-bold text-stone-600 uppercase mb-1">Mode of Payment</label>
                  <PaymentMethodSelect value={newPreOrder.payment_method} onChange={(payment_method) => setNewPreOrder({...newPreOrder, payment_method})} />
                  {newPreOrder.payment_method === SPLIT_PAYMENT && <SplitPaymentFields value={newPreOrder.payment_split} total={parseFloat(newPreOrder.down_payment) || 0} totalLabel="down payment" onChange={(payment_split) => setNewPreOrder({...newPreOrder, payment_split})} />}
                </div>

                <div className="mb-3">
                  <label className="block text-[10px] font-bold text-stone-600 uppercase mb-1">Promo Code / Discount</label>
                  <PromoFields value={newPreOrder} onChange={(change) => setNewPreOrder(withPreOrderBalance({...newPreOrder, ...change}))} />
                  {preOrderTotals(newPreOrder).discount > 0 && (
                    <div className={`flex justify-between mt-2 text-xs font-black ${preOrderTotals(newPreOrder).total < 0 ? 'text-rose-600' : 'text-pink-700'}`}>
                      <span>{preOrderTotals(newPreOrder).total < 0 ? 'Discount is more than the price' : `Discount -₱${preOrderTotals(newPreOrder).discount.toFixed(2)}`}</span>
                      <span>Total ₱{Math.max(0, preOrderTotals(newPreOrder).total).toFixed(2)}</span>
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-between bg-[#f9f6f0] p-3 rounded-lg border border-stone-200">
                  <span className="text-xs font-extrabold text-stone-600 uppercase">Remaining Balance:</span>
                  <span className={`text-xl font-black ${newPreOrder.is_paid ? 'text-emerald-500' : 'text-rose-600'}`}>
                    ₱{newPreOrder.balance || '0.00'}
                  </span>
                </div>
                
                {newPreOrder.is_paid && (
                  <div className="mt-2 text-center text-[10px] font-black text-emerald-600 uppercase tracking-widest bg-emerald-50 py-1.5 rounded-lg border border-emerald-200">
                    ✅ Fully Paid
                  </div>
                )}
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-stone-100 shrink-0">
                <button type="button" onClick={() => setShowPreOrderModal(false)} className="px-4 py-2 rounded-lg text-sm font-semibold text-stone-600 hover:bg-stone-100">Cancel</button>
                <button type="submit" className="bg-pink-600 hover:bg-pink-700 text-white font-extrabold px-5 py-2.5 rounded-xl shadow text-sm transition">Save Pre-Order</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ========================================== */}
      {/* EDIT PRE-ORDER MODAL                       */}
      {/* ========================================== */}
      {showEditPreOrderModal && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 z-50 animate-fade-in">
          <div className="bg-white rounded-3xl max-w-sm w-full p-6 shadow-2xl overflow-hidden border border-stone-200 max-h-[95vh] flex flex-col">
            <div className="flex justify-between items-center border-b pb-3 mb-4 border-stone-100 shrink-0">
              <h2 className="text-lg font-black text-stone-900 flex items-center gap-2"><span>✏️</span> Edit Pre-Order</h2>
              <button onClick={() => setShowEditPreOrderModal(false)} className="text-stone-400 hover:text-stone-600 font-bold text-xl">&times;</button>
            </div>

            <form onSubmit={handleUpdatePreOrder} className="space-y-4 overflow-y-auto pr-1 flex-1">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[10px] font-bold text-stone-600 uppercase mb-1">Customer Name (Buyer)</label>
                  <input 
                    type="text" required 
                    value={editPreOrder.customer_name || ''} onChange={(e) => setEditPreOrder({...editPreOrder, customer_name: e.target.value})}
                    className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-bold focus:ring-2 focus:ring-amber-500 focus:outline-none bg-[#f9f6f0]"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-bold text-stone-600 uppercase mb-1">Recipient Name</label>
                  <input 
                    type="text" placeholder="Optional" 
                    value={editPreOrder.recipient_name || ''} onChange={(e) => setEditPreOrder({...editPreOrder, recipient_name: e.target.value})}
                    className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-bold focus:ring-2 focus:ring-amber-500 focus:outline-none bg-[#f9f6f0]"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[10px] font-bold text-stone-600 uppercase mb-1">Contact Number</label>
                  <input 
                    type="text" placeholder="Optional" 
                    value={editPreOrder.contact_number || ''} onChange={(e) => setEditPreOrder({...editPreOrder, contact_number: e.target.value})}
                    className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-bold focus:ring-2 focus:ring-amber-500 focus:outline-none bg-[#f9f6f0]"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-bold text-stone-600 uppercase mb-1">Delivery Address</label>
                  <input 
                    type="text" placeholder="Optional" 
                    value={editPreOrder.address || ''} onChange={(e) => setEditPreOrder({...editPreOrder, address: e.target.value})}
                    className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-bold focus:ring-2 focus:ring-amber-500 focus:outline-none bg-[#f9f6f0]"
                  />
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-xs font-bold text-stone-600 uppercase">Items</label>
                  <button type="button" onClick={addEditPreOrderItemRow} className="text-[10px] font-black text-amber-600 hover:text-amber-700 uppercase">+ Add Item</button>
                </div>
                <div className="space-y-2">
                  {editPreOrder.items.map((it, idx) => (
                    <div key={`edit-po-item-${idx}`} className="bg-[#f9f6f0] p-3 rounded-xl border border-stone-200 space-y-2">
                      <div className="flex items-center gap-2">
                        <select
                          required
                          value={it.item_name}
                          onChange={(e) => updateEditPreOrderItem(idx, 'item_name', e.target.value)}
                          className="flex-1 border border-stone-300 rounded-lg p-2 text-sm font-bold focus:ring-2 focus:ring-amber-500 focus:outline-none bg-white"
                        >
                          <option value="" disabled>-- Select a Style --</option>
                          {preOrderStyleNames.map(name => (
                            <option key={`edit-po-opt-${idx}-${name}`} value={name}>{name}</option>
                          ))}
                        </select>
                        {editPreOrder.items.length > 1 && (
                          <button type="button" onClick={() => removeEditPreOrderItemRow(idx)} className="text-rose-500 hover:text-rose-700 font-black text-lg leading-none px-1" title="Remove item">&times;</button>
                        )}
                      </div>
                      <div className="grid grid-cols-3 gap-2">
                        <select
                          required
                          value={it.size || ''}
                          onChange={(e) => updateEditPreOrderItem(idx, 'size', e.target.value)}
                          disabled={!styleVariant(it.item_name, it.color)}
                          className="border border-stone-300 rounded-lg p-2 text-xs font-bold focus:ring-2 focus:ring-amber-500 focus:outline-none bg-white"
                        >
                          <option value="" disabled>Size</option>
                          {parseSafeArray(styleVariant(it.item_name, it.color)?.sizes).map(s => (
                            (() => {
                              const available = preOrderAvailable(it.item_name, it.color, s?.size, preOrderItemList((preOrders || []).find(o => o?.id === editPreOrder.id)));
                              return (
                                <option key={`edit-po-sz-${idx}-${s?.size}`} value={s?.size} disabled={available <= 0}>
                                  {displaySize(s?.size)} {available <= 0 ? '(Out)' : ''}
                                </option>
                              );
                            })()
                          ))}
                          {it.size && !parseSafeArray(styleVariant(it.item_name, it.color)?.sizes).find(s => String(s?.size) === it.size) && (
                            <option value={it.size}>{displaySize(it.size)}</option>
                          )}
                        </select>
                        <select
                          // "No color" has an empty value, which a required select treats as unanswered,
                          // so a colour is only required when the style has no colourless version.
                          required={!styleVariants(it.item_name).some(v => normColorKey(v?.color) === '')}
                          value={it.color || ''}
                          onChange={(e) => updateEditPreOrderItem(idx, 'color', e.target.value)}
                          disabled={!it.item_name}
                          className="border border-stone-300 rounded-lg p-2 text-xs font-bold focus:ring-2 focus:ring-amber-500 focus:outline-none bg-white"
                        >
                          {(() => {
                            const variants = styleVariants(it.item_name);
                            const hasPlain = variants.some(v => normColorKey(v?.color) === '');
                            const colors = variants.map(v => String(v?.color || '')).filter(c => normColorKey(c) !== '');
                            // A colour typed on an older pre-order that no longer matches a variant stays selectable.
                            if (it.color && normColorKey(it.color) !== '' && !colors.includes(it.color)) colors.push(it.color);
                            return [
                              <option key="plain" value="" disabled={!hasPlain}>{hasPlain ? 'No color' : 'Color'}</option>,
                              ...colors.map(c => <option key={`edit-po-clr-${idx}-${c}`} value={c}>{c}</option>)
                            ];
                          })()}
                        </select>
                        <input
                          type="number" min="1" placeholder="Qty" required
                          value={it.quantity} onChange={(e) => updateEditPreOrderItem(idx, 'quantity', e.target.value)}
                          className="border border-stone-300 rounded-lg p-2 text-xs font-bold focus:ring-2 focus:ring-amber-500 focus:outline-none bg-white"
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="bg-white p-4 rounded-xl border border-stone-300 mt-2">
                <div className="grid grid-cols-2 gap-3 mb-3">
                  <div>
                    <label className="block text-[10px] font-bold text-stone-600 uppercase mb-1">Price (₱)</label>
                    <input 
                      type="number" step="0.01" min="0" placeholder="0.00" required
                      value={editPreOrder.price} 
                      onChange={(e) => {
                        setEditPreOrder(withPreOrderBalance({...editPreOrder, price: e.target.value}));
                      }}
                      className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-black text-stone-800 focus:ring-2 focus:ring-amber-500 focus:outline-none bg-[#f9f6f0]"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-bold text-stone-600 uppercase mb-1">Down Payment (₱)</label>
                    <input 
                      type="number" step="0.01" min="0" placeholder="0.00" required
                      value={editPreOrder.down_payment} 
                      onChange={(e) => {
                        setEditPreOrder(withPreOrderBalance({...editPreOrder, down_payment: e.target.value}));
                      }}
                      className="w-full border border-stone-300 rounded-lg p-2.5 text-sm font-black text-emerald-600 focus:ring-2 focus:ring-amber-500 focus:outline-none bg-[#f9f6f0]"
                    />
                  </div>
                </div>

                <div className="mb-3">
                  <label className="block text-[10px] font-bold text-stone-600 uppercase mb-1">Mode of Payment</label>
                  <PaymentMethodSelect value={editPreOrder.payment_method} onChange={(payment_method) => setEditPreOrder({...editPreOrder, payment_method})} />
                  {editPreOrder.payment_method === SPLIT_PAYMENT && <SplitPaymentFields value={editPreOrder.payment_split} total={parseFloat(editPreOrder.down_payment) || 0} totalLabel="down payment" onChange={(payment_split) => setEditPreOrder({...editPreOrder, payment_split})} />}
                </div>

                <div className="mb-3">
                  <label className="block text-[10px] font-bold text-stone-600 uppercase mb-1">Promo Code / Discount</label>
                  <PromoFields value={editPreOrder} onChange={(change) => setEditPreOrder(withPreOrderBalance({...editPreOrder, ...change}))} />
                  {preOrderTotals(editPreOrder).discount > 0 && (
                    <div className={`flex justify-between mt-2 text-xs font-black ${preOrderTotals(editPreOrder).total < 0 ? 'text-rose-600' : 'text-pink-700'}`}>
                      <span>{preOrderTotals(editPreOrder).total < 0 ? 'Discount is more than the price' : `Discount -₱${preOrderTotals(editPreOrder).discount.toFixed(2)}`}</span>
                      <span>Total ₱{Math.max(0, preOrderTotals(editPreOrder).total).toFixed(2)}</span>
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-between bg-[#f9f6f0] p-3 rounded-lg border border-stone-200">
                  <span className="text-xs font-extrabold text-stone-600 uppercase">Remaining Balance:</span>
                  <span className={`text-xl font-black ${editPreOrder.is_paid ? 'text-emerald-500' : 'text-rose-600'}`}>
                    ₱{editPreOrder.balance || '0.00'}
                  </span>
                </div>
                
                {editPreOrder.is_paid && (
                  <div className="mt-2 text-center text-[10px] font-black text-emerald-600 uppercase tracking-widest bg-emerald-50 py-1.5 rounded-lg border border-emerald-200">
                    ✅ Fully Paid
                  </div>
                )}
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-stone-100 shrink-0">
                <button type="button" onClick={() => setShowEditPreOrderModal(false)} className="px-4 py-2 rounded-lg text-sm font-semibold text-stone-600 hover:bg-stone-100">Cancel</button>
                <button type="submit" className="bg-amber-500 hover:bg-amber-600 text-white font-extrabold px-5 py-2.5 rounded-xl shadow text-sm transition">Update</button>
              </div>
            </form>
          </div>
        </div>
      )}

    </div>
  );
}

function ProtectedRoute({ children }) {
  // Only a quick check that a login exists; the backend refuses every admin request without a valid token.
  return isLoggedIn() ? children : <Navigate to="/login" replace />;
}

export default function App() {
  return (
    <ErrorBoundary>
      <Router>
        <Routes>
          <Route path="/" element={<CustomerView />} />
          <Route path="/login" element={<LoginScreen />} />
          <Route path="/admin" element={<ProtectedRoute><AdminDashboard /></ProtectedRoute>} />
        </Routes>
      </Router>
    </ErrorBoundary>
  );
}