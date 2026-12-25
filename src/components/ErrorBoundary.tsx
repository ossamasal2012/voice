import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    hasError: false,
    message: '',
  };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message || 'حدث خطأ غير متوقع في عرض التطبيق.',
    };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // captured in state
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          dir="rtl"
          className="min-h-screen bg-[#080B10] text-slate-100 flex items-center justify-center p-6"
        >
          <div className="max-w-md w-full bg-[#10151E] border border-rose-500/40 rounded-xl p-6 flex flex-col gap-3 text-right">
            <h1 className="text-base font-bold text-rose-400">تعذر تشغيل الواجهة في هذا المتصفح</h1>
            <p className="text-xs text-slate-300 leading-relaxed">{this.state.message}</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-2 py-2 px-4 rounded-lg bg-cyan-500 text-slate-950 text-xs font-bold cursor-pointer self-start"
            >
              إعادة تحميل الصفحة
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
