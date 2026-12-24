import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

interface Props {
  count: number;
  /** 每一行的高度 */
  row: number;
  className: string;
  label: string;
  render(index: number): ReactNode;
  /** 捲到這一行；token 改變時才會捲動 */
  target?: number;
  token?: unknown;
  onColumns?: (columns: number) => void;
  children?: ReactNode;
}

/** 虛擬捲動：只畫看得到的行 */
export function Virtual({ count, row, className, label, render, target = -1, token, onColumns, children }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);
  const [height, setHeight] = useState(600);
  useEffect(() => {
    const el = box.current!;
    const measure = () => {
      setHeight(el.clientHeight);
      if (!onColumns) return;
      const probe = document.createElement('span');
      probe.textContent = '0'.repeat(100);
      probe.className = 'probe';
      el.append(probe);
      const style = getComputedStyle(el);
      onColumns(Math.max(20, Math.floor((el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)) / (probe.getBoundingClientRect().width / 100))));
      probe.remove();
    };
    const ob = new ResizeObserver(measure);
    ob.observe(el);
    return () => ob.disconnect();
  }, [onColumns]);
  useLayoutEffect(() => {
    const el = box.current!;
    if (target < 0) return;
    const y = target * row;
    if (y < el.scrollTop + row || y > el.scrollTop + el.clientHeight - row * 2) el.scrollTop = y - el.clientHeight / 2;
    setTop(el.scrollTop); // 不等捲動事件，立刻畫出目標行
  }, [target, token, row]);
  const first = Math.max(0, Math.min(Math.floor(top / row) - 8, count - 1));
  const last = Math.min(count, first + Math.ceil(height / row) + 16);
  const rows: ReactNode[] = [];
  for (let i = first; i < last; i++) rows.push(render(i));
  return (
    <div className={className} ref={box} tabIndex={0} role="region" aria-label={label} onScroll={(e) => setTop(e.currentTarget.scrollTop)}>
      <div style={{ height: first * row }} />
      {rows}
      <div style={{ height: Math.max(0, count - last) * row }} />
      {children}
    </div>
  );
}
