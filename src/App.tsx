import { useMemo, useState } from 'react';
import { Bluetooth, Check, Copy, Cpu, Radio, UserCheck, Users, Video, Wifi } from 'lucide-react';
import { normalizeRoomCode } from './audioEngineLogic';
import { PersonConsole, type TransportMode } from './components/PersonConsole';

type StudioTab = 'person1' | 'person2';

export default function App() {
  const initialQuery = useMemo(() => {
    if (typeof window === 'undefined') return { tab: 'person1' as StudioTab, code: '' };
    const params = new URLSearchParams(window.location.search);
    const join = normalizeRoomCode(params.get('join') || '');
    return {
      tab: (join.length >= 4 ? 'person2' : 'person1') as StudioTab,
      code: join,
    };
  }, []);

  const [activeTab, setActiveTab] = useState<StudioTab>(initialQuery.tab);
  const [transportMode, setTransportMode] = useState<TransportMode>('wifi');
  const [copiedAppUrl, setCopiedAppUrl] = useState<boolean>(false);

  const p1ClientId = useMemo(
    () => `p1-${Math.random().toString(36).slice(2, 9)}`,
    []
  );
  const p2ClientId = useMemo(
    () => `p2-${Math.random().toString(36).slice(2, 9)}`,
    []
  );

  const handleCopyStudioUrl = () => {
    if (typeof window === 'undefined') return;
    navigator.clipboard?.writeText(window.location.origin + window.location.pathname).catch(() => {});
    setCopiedAppUrl(true);
    setTimeout(() => setCopiedAppUrl(false), 1800);
  };

  return (
    <div className="min-h-screen bg-[#080B10] text-slate-100 flex flex-col">
      {/* Sticky 3-Zone Top Header */}
      <header className="sticky top-0 z-30 border-b border-[#1E2838] bg-[#080B10]/90 backdrop-blur-md">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-4">
          {/* Zone 1: Brand Wordmark */}
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-cyan-500/15 border border-cyan-500/35 flex items-center justify-center text-cyan-400 shrink-0">
              <Radio className="w-4 h-4" />
            </div>
            <div className="flex flex-col leading-tight truncate">
              <span className="font-bold text-sm sm:text-base text-slate-100">صدى مباشر</span>
              <span dir="ltr" className="text-[11px] font-mono text-slate-400 hidden sm:inline">
                SadaLink Full-Duplex A/V
              </span>
            </div>
          </div>

          {/* Zone 2: Single-line Navigation Links */}
          <nav aria-label="التنقل الرئيسي" className="hidden md:flex items-center gap-6 text-xs font-medium text-slate-300">
            <a href="#studio" className="hover:text-cyan-400 transition whitespace-nowrap">
              استوديو البث
            </a>
            <a href="#how-it-works" className="hover:text-cyan-400 transition whitespace-nowrap">
              آلية العمل
            </a>
            <a href="#specs" className="hover:text-cyan-400 transition whitespace-nowrap">
              المواصفات الفنية
            </a>
          </nav>

          {/* Zone 3: Primary Action */}
          <button
            type="button"
            onClick={handleCopyStudioUrl}
            className="px-3 py-1.5 rounded-lg bg-[#10151E] hover:bg-[#161E2B] border border-[#233044] text-xs font-medium text-slate-200 flex items-center gap-1.5 transition cursor-pointer shrink-0"
          >
            {copiedAppUrl ? (
              <Check className="w-3.5 h-3.5 text-emerald-400" />
            ) : (
              <Copy className="w-3.5 h-3.5 text-cyan-400" />
            )}
            <span>{copiedAppUrl ? 'تم النسخ' : 'نسخ رابط الاستوديو'}</span>
          </button>
        </div>
      </header>

      <main id="studio" className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-6 sm:py-8 flex flex-col gap-6">
        {/* Hero Header + Dual Switchers */}
        <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-5 pb-4 border-b border-[#1E2838]">
          <div className="flex flex-col gap-2 max-w-2xl">
            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-100">
              بث صوتي وكاميرا ثنائي الاتجاه بين شخصين
            </h1>
            <p className="text-sm text-slate-400 leading-relaxed">
              تواصل لحظياً بصوت 128 عينة وكاميرا مباشرة: يستطيع كل من الشخص الأول والشخص الثاني
              فتح الميكروفون والكاميرا في نفس الوقت عبر الواي فاي أو البلوتوث.
            </p>
          </div>

          <div className="flex flex-col sm:flex-row gap-3 w-full lg:w-auto">
            {/* Person Tab Switcher */}
            <div
              role="tablist"
              aria-label="اختيار الشخص"
              className="grid grid-cols-2 p-1 rounded-xl bg-[#10151E] border border-[#1E2838] gap-1 w-full sm:w-auto"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'person1'}
                data-testid="tab-person1"
                onClick={() => setActiveTab('person1')}
                className={`min-w-0 px-3 sm:px-5 py-2.5 rounded-lg text-xs sm:text-sm font-bold flex items-center justify-center gap-1.5 transition cursor-pointer whitespace-nowrap ${
                  activeTab === 'person1'
                    ? 'bg-cyan-500 text-slate-950'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                <UserCheck className="w-4 h-4 shrink-0" />
                <span>الشخص الأول</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'person2'}
                data-testid="tab-person2"
                onClick={() => setActiveTab('person2')}
                className={`min-w-0 px-3 sm:px-5 py-2.5 rounded-lg text-xs sm:text-sm font-bold flex items-center justify-center gap-1.5 transition cursor-pointer whitespace-nowrap ${
                  activeTab === 'person2'
                    ? 'bg-amber-400 text-slate-950'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                <Users className="w-4 h-4 shrink-0" />
                <span>الشخص الثاني</span>
              </button>
            </div>

            {/* Connection Transport Switcher */}
            <div
              aria-label="طريقة الاتصال بين الجهازين"
              className="grid grid-cols-2 p-1 rounded-xl bg-[#10151E] border border-[#1E2838] gap-1 w-full sm:w-auto"
            >
              <button
                type="button"
                data-testid="transport-wifi"
                onClick={() => setTransportMode('wifi')}
                className={`min-w-0 px-2.5 sm:px-4 py-2.5 rounded-lg text-xs sm:text-sm font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer whitespace-nowrap ${
                  transportMode === 'wifi'
                    ? 'bg-[#1D283A] text-cyan-300 border border-cyan-500/40'
                    : 'text-slate-400 hover:text-slate-200 border border-transparent'
                }`}
              >
                <Wifi className="w-4 h-4 shrink-0" />
                <span>اتصال واي فاي</span>
              </button>
              <button
                type="button"
                data-testid="transport-bluetooth"
                onClick={() => setTransportMode('bluetooth')}
                className={`min-w-0 px-2.5 sm:px-4 py-2.5 rounded-lg text-xs sm:text-sm font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer whitespace-nowrap ${
                  transportMode === 'bluetooth'
                    ? 'bg-[#1D283A] text-sky-300 border border-sky-500/40'
                    : 'text-slate-400 hover:text-slate-200 border border-transparent'
                }`}
              >
                <Bluetooth className="w-4 h-4 shrink-0" />
                <span>اتصال بلوتوث</span>
              </button>
            </div>
          </div>
        </div>

        {/* Keep both Person consoles mounted so switching tabs keeps rooms and streams alive */}
        <div className={activeTab === 'person1' ? 'block' : 'hidden'}>
          <PersonConsole role="host" transportMode={transportMode} clientId={p1ClientId} />
        </div>
        <div className={activeTab === 'person2' ? 'block' : 'hidden'}>
          <PersonConsole
            role="receiver"
            transportMode={transportMode}
            clientId={p2ClientId}
            initialRoomCode={initialQuery.code}
          />
        </div>

        {/* How It Works & Technical Specs */}
        <section id="how-it-works" className="pt-4 border-t border-[#1E2838]">
          <div id="specs" className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <article className="bg-[#10151E] border border-[#1E2838] rounded-xl p-5 flex flex-col gap-2">
              <div className="flex items-center gap-2 text-cyan-400 text-xs font-mono-tabular font-semibold">
                <Cpu className="w-4 h-4" />
                <span>01 · AudioWorklet &amp; Full-Duplex PCM</span>
              </div>
              <h3 className="text-sm font-bold text-slate-100">صوت مزدوج الاتجاه بـ 128 عينة</h3>
              <p className="text-xs text-slate-400 leading-relaxed">
                يستطيع الشخص الأول والشخص الثاني إرسال واستقبال الصوت الخام 48kHz في آن واحد
                مع تعطيل معالجات التأخير لمنح أسرع استجابة لحظية.
              </p>
            </article>

            <article className="bg-[#10151E] border border-[#1E2838] rounded-xl p-5 flex flex-col gap-2">
              <div className="flex items-center gap-2 text-sky-400 text-xs font-mono-tabular font-semibold">
                <Video className="w-4 h-4" />
                <span>02 · Live Bidirectional Camera</span>
              </div>
              <h3 className="text-sm font-bold text-slate-100">كاميرا فورية متبادلة في الغرفة</h3>
              <p className="text-xs text-slate-400 leading-relaxed">
                قنوات WebRTC sendrecv جاهزة مع مسار احتياطي تلقائي لبث الفيديو لضمان ظهور
                الكاميرا بين الطرفين فوراً دون انقطاع عند تبديل الكاميرا الأمامية والخلفية.
              </p>
            </article>

            <article className="bg-[#10151E] border border-[#1E2838] rounded-xl p-5 flex flex-col gap-2">
              <div className="flex items-center gap-2 text-amber-400 text-xs font-mono-tabular font-semibold">
                <Wifi className="w-4 h-4" />
                <span>03 · Wi-Fi + Bluetooth Direct</span>
              </div>
              <h3 className="text-sm font-bold text-slate-100">اتصال عبر الواي فاي أو البلوتوث</h3>
              <p className="text-xs text-slate-400 leading-relaxed">
                يعمل بالربط التلقائي برمز غرفة عبر الخادم أو P2P السحابي في وضع الواي فاي، أو
                عبر الفحص والاقتران المباشر في وضع البلوتوث.
              </p>
            </article>
          </div>
        </section>
      </main>
    </div>
  );
}
