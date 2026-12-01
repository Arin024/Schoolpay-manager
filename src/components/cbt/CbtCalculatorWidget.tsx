import React, { useEffect, useState } from 'react';
import { Calculator, Delete, X } from 'lucide-react';

interface CbtCalculatorWidgetProps {
  open: boolean;
  onClose: () => void;
}

/**
 * Safe recursive-descent arithmetic expression evaluator (no eval / no Function).
 * Supports +, -, *, /, parentheses, unary minus, and decimals.
 */
function evaluateSafeExpression(raw: string): number | null {
  const cleaned = raw
    .replace(/×/g, '*')
    .replace(/÷/g, '/')
    .replace(/−/g, '-')
    .replace(/\s+/g, '');

  if (!cleaned || !/^[0-9+\-*/().]+$/.test(cleaned)) return null;

  let pos = 0;

  function parseExpression(): number {
    let val = parseTerm();
    while (pos < cleaned.length) {
      const ch = cleaned[pos];
      if (ch === '+') {
        pos++;
        val += parseTerm();
      } else if (ch === '-') {
        pos++;
        val -= parseTerm();
      } else {
        break;
      }
    }
    return val;
  }

  function parseTerm(): number {
    let val = parseFactor();
    while (pos < cleaned.length) {
      const ch = cleaned[pos];
      if (ch === '*') {
        pos++;
        val *= parseFactor();
      } else if (ch === '/') {
        pos++;
        const divisor = parseFactor();
        if (divisor === 0) return Number.NaN;
        val /= divisor;
      } else {
        break;
      }
    }
    return val;
  }

  function parseFactor(): number {
    if (pos < cleaned.length && cleaned[pos] === '+') {
      pos++;
      return parseFactor();
    }
    if (pos < cleaned.length && cleaned[pos] === '-') {
      pos++;
      return -parseFactor();
    }
    if (pos < cleaned.length && cleaned[pos] === '(') {
      pos++;
      const val = parseExpression();
      if (cleaned[pos] !== ')') return Number.NaN;
      pos++;
      return val;
    }
    const start = pos;
    let seenDot = false;
    while (pos < cleaned.length) {
      const ch = cleaned[pos];
      if (ch >= '0' && ch <= '9') {
        pos++;
      } else if (ch === '.' && !seenDot) {
        seenDot = true;
        pos++;
      } else {
        break;
      }
    }
    if (start === pos) return Number.NaN;
    return Number(cleaned.slice(start, pos));
  }

  const result = parseExpression();
  if (pos !== cleaned.length || !Number.isFinite(result)) return null;
  return Math.round(result * 1e10) / 1e10;
}

export const CbtCalculatorWidget: React.FC<CbtCalculatorWidgetProps> = ({ open, onClose }) => {
  const [expr, setExpr] = useState('');
  const [display, setDisplay] = useState('0');
  const [historyLine, setHistoryLine] = useState('');

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const appendToken = (token: string) => {
    setExpr((prev) => {
      const next = prev + token;
      setDisplay(next);
      return next;
    });
  };

  const handleClear = () => {
    setExpr('');
    setDisplay('0');
    setHistoryLine('');
  };

  const handleBackspace = () => {
    setExpr((prev) => {
      const next = prev.slice(0, -1);
      setDisplay(next || '0');
      return next;
    });
  };

  const handleEvaluate = () => {
    if (!expr.trim()) return;
    const res = evaluateSafeExpression(expr);
    if (res === null) {
      setDisplay('Error');
      return;
    }
    setHistoryLine(`${expr} =`);
    const formatted = String(res);
    setDisplay(formatted);
    setExpr(formatted);
  };

  const applyUnary = (op: 'sqrt' | 'sq' | 'pct' | 'neg') => {
    const val = expr.trim() ? evaluateSafeExpression(expr) : Number(display);
    if (val === null || !Number.isFinite(val)) {
      setDisplay('Error');
      return;
    }
    let nextVal: number | null = null;
    let label = '';
    if (op === 'sqrt') {
      if (val < 0) {
        setDisplay('Error');
        return;
      }
      nextVal = Math.round(Math.sqrt(val) * 1e10) / 1e10;
      label = `√(${val}) =`;
    } else if (op === 'sq') {
      nextVal = Math.round(val * val * 1e10) / 1e10;
      label = `(${val})² =`;
    } else if (op === 'pct') {
      nextVal = Math.round((val / 100) * 1e10) / 1e10;
      label = `${val}% =`;
    } else if (op === 'neg') {
      nextVal = -val;
      label = `-(${val}) =`;
    }
    if (nextVal !== null) {
      setHistoryLine(label);
      const formatted = String(nextVal);
      setDisplay(formatted);
      setExpr(formatted);
    }
  };

  const btnBase =
    'h-10 rounded-lg text-sm font-semibold transition cursor-pointer flex items-center justify-center select-none tabular-nums';

  return (
    <div
      className="fixed bottom-4 right-4 z-50 w-72 sm:w-80 bg-slate-900 text-white rounded-2xl border border-slate-700 shadow-2xl overflow-hidden"
      role="dialog"
      aria-label="On-screen CBT Calculator"
    >
      <div className="px-4 py-2.5 bg-slate-950 border-b border-slate-800 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
          <Calculator className="w-4 h-4 text-emerald-400" />
          <span>CBT Exam Calculator</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
          aria-label="Close calculator"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Screen */}
      <div className="px-4 py-3 bg-slate-950/60 border-b border-slate-800 text-right font-mono tabular-nums">
        <p className="text-[11px] text-slate-400 min-h-4 truncate">{historyLine || '\u00A0'}</p>
        <p className="text-2xl font-bold text-white truncate mt-0.5">{display}</p>
      </div>

      {/* Keys */}
      <div className="p-3 grid grid-cols-4 gap-1.5">
        <button type="button" onClick={handleClear} className={`${btnBase} bg-rose-950/80 hover:bg-rose-900 text-rose-200`}>
          C
        </button>
        <button type="button" onClick={handleBackspace} className={`${btnBase} bg-slate-800 hover:bg-slate-700 text-slate-200`} aria-label="Backspace">
          <Delete className="w-4 h-4" />
        </button>
        <button type="button" onClick={() => appendToken('(')} className={`${btnBase} bg-slate-800 hover:bg-slate-700 text-slate-200`}>
          (
        </button>
        <button type="button" onClick={() => appendToken(')')} className={`${btnBase} bg-slate-800 hover:bg-slate-700 text-slate-200`}>
          )
        </button>

        <button type="button" onClick={() => applyUnary('sqrt')} className={`${btnBase} bg-slate-800 hover:bg-slate-700 text-emerald-300 text-xs`}>
          √x
        </button>
        <button type="button" onClick={() => applyUnary('sq')} className={`${btnBase} bg-slate-800 hover:bg-slate-700 text-emerald-300 text-xs`}>
          x²
        </button>
        <button type="button" onClick={() => applyUnary('pct')} className={`${btnBase} bg-slate-800 hover:bg-slate-700 text-emerald-300 text-xs`}>
          %
        </button>
        <button type="button" onClick={() => appendToken('÷')} className={`${btnBase} bg-slate-700 hover:bg-slate-600 text-emerald-300 text-base`}>
          ÷
        </button>

        {['7', '8', '9'].map((d) => (
          <button key={d} type="button" onClick={() => appendToken(d)} className={`${btnBase} bg-slate-800/90 hover:bg-slate-700 text-white`}>
            {d}
          </button>
        ))}
        <button type="button" onClick={() => appendToken('×')} className={`${btnBase} bg-slate-700 hover:bg-slate-600 text-emerald-300 text-base`}>
          ×
        </button>

        {['4', '5', '6'].map((d) => (
          <button key={d} type="button" onClick={() => appendToken(d)} className={`${btnBase} bg-slate-800/90 hover:bg-slate-700 text-white`}>
            {d}
          </button>
        ))}
        <button type="button" onClick={() => appendToken('−')} className={`${btnBase} bg-slate-700 hover:bg-slate-600 text-emerald-300 text-base`}>
          −
        </button>

        {['1', '2', '3'].map((d) => (
          <button key={d} type="button" onClick={() => appendToken(d)} className={`${btnBase} bg-slate-800/90 hover:bg-slate-700 text-white`}>
            {d}
          </button>
        ))}
        <button type="button" onClick={() => appendToken('+')} className={`${btnBase} bg-slate-700 hover:bg-slate-600 text-emerald-300 text-base`}>
          +
        </button>

        <button type="button" onClick={() => applyUnary('neg')} className={`${btnBase} bg-slate-800/90 hover:bg-slate-700 text-slate-200`}>
          ±
        </button>
        <button type="button" onClick={() => appendToken('0')} className={`${btnBase} bg-slate-800/90 hover:bg-slate-700 text-white`}>
          0
        </button>
        <button type="button" onClick={() => appendToken('.')} className={`${btnBase} bg-slate-800/90 hover:bg-slate-700 text-white`}>
          .
        </button>
        <button type="button" onClick={handleEvaluate} className={`${btnBase} bg-emerald-600 hover:bg-emerald-500 text-white text-base font-bold`}>
          =
        </button>
      </div>
    </div>
  );
};
