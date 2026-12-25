import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import './index.css';

const rootEl = document.getElementById('root');

if (typeof window !== 'undefined' && rootEl) {
  window.addEventListener('error', (ev) => {
    if (rootEl.childElementCount === 0) {
      const wrap = document.createElement('div');
      wrap.dir = 'rtl';
      wrap.className = 'min-h-screen bg-[#080B10] text-slate-100 flex items-center justify-center p-6';
      const box = document.createElement('div');
      box.className = 'max-w-md w-full bg-[#10151E] border border-rose-500/40 rounded-xl p-6';
      const title = document.createElement('h2');
      title.className = 'text-base font-bold text-rose-400 mb-2';
      title.textContent = 'تعذر تحميل الواجهة';
      const msg = document.createElement('p');
      msg.className = 'text-xs text-slate-300';
      msg.textContent = String(ev.message || 'خطأ غير متوقع في التشغيل');
      box.append(title, msg);
      wrap.append(box);
      rootEl.replaceChildren(wrap);
    }
  });
}

if (rootEl) {
  createRoot(rootEl).render(
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  );
}
