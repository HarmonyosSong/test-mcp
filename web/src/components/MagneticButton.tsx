import { gsap } from 'gsap';
import { useEffect, useRef, type ButtonHTMLAttributes } from 'react';
import './interactive-effects.css';

/** 小幅磁吸 + 按压回弹；保留原生 button 行为和全部可访问性。 */
export function MagneticButton({
  children,
  className = '',
  onPointerMove,
  onPointerLeave,
  onPointerDown,
  onPointerUp,
  onPointerCancel,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement>) {
  const buttonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(
    () => () => {
      if (buttonRef.current) gsap.killTweensOf(buttonRef.current);
    },
    [],
  );

  const animate = (vars: { x?: number; y?: number; scale?: number; duration: number; ease: string }) => {
    const button = buttonRef.current;
    if (!button || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    gsap.to(button, { ...vars, overwrite: 'auto' });
  };

  const reset = () => animate({ x: 0, y: 0, scale: 1, duration: 0.28, ease: 'elastic.out(1, 0.65)' });

  return (
    <button
      {...props}
      ref={buttonRef}
      className={`magnetic-button ${className}`.trim()}
      onPointerMove={(event) => {
        onPointerMove?.(event);
        if (event.pointerType !== 'mouse' || props.disabled) return;
        const rect = event.currentTarget.getBoundingClientRect();
        const x = ((event.clientX - rect.left) / rect.width - 0.5) * 8;
        const y = ((event.clientY - rect.top) / rect.height - 0.5) * 6;
        animate({ x, y, duration: 0.16, ease: 'power2.out' });
      }}
      onPointerLeave={(event) => {
        onPointerLeave?.(event);
        reset();
      }}
      onPointerDown={(event) => {
        onPointerDown?.(event);
        if (event.pointerType === 'mouse') animate({ scale: 0.95, duration: 0.08, ease: 'power1.out' });
      }}
      onPointerUp={(event) => {
        onPointerUp?.(event);
        animate({ scale: 1, duration: 0.18, ease: 'back.out(2.2)' });
      }}
      onPointerCancel={(event) => {
        onPointerCancel?.(event);
        reset();
      }}
    >
      {children}
    </button>
  );
}
