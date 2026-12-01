const ICON_SIZE = 64;
const FRAME_INTERVAL_MS = 720;

function roundedRect(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  context.beginPath();
  context.moveTo(x + radius, y);
  context.lineTo(x + width - radius, y);
  context.quadraticCurveTo(x + width, y, x + width, y + radius);
  context.lineTo(x + width, y + height - radius);
  context.quadraticCurveTo(x + width, y + height, x + width - radius, y + height);
  context.lineTo(x + radius, y + height);
  context.quadraticCurveTo(x, y + height, x, y + height - radius);
  context.lineTo(x, y + radius);
  context.quadraticCurveTo(x, y, x + radius, y);
  context.closePath();
}

/**
 * Canvas 动态 favicon：SVG 静态图标兜底，支持时逐帧替换为 PNG data URL。
 * 720ms 一帧，不做高频闪烁；减少动态效果时只渲染一帧。
 */
export function startAnimatedFavicon(): () => void {
  const link = document.querySelector<HTMLLinkElement>("link[rel~='icon']");
  if (!link) return () => undefined;
  const canvas = document.createElement('canvas');
  canvas.width = ICON_SIZE;
  canvas.height = ICON_SIZE;
  const context = canvas.getContext('2d');
  if (!context) return () => undefined;

  const originalHref = link.href;
  const originalType = link.type;
  const media = window.matchMedia('(prefers-reduced-motion: reduce)');
  let timer: number | undefined;
  let frame = 0;

  const render = () => {
    const hue = (28 + frame * 34) % 360;
    const pulse = (Math.sin(frame * 1.35) + 1) / 2;
    context.clearRect(0, 0, ICON_SIZE, ICON_SIZE);

    context.save();
    roundedRect(context, 2, 2, 60, 60, 15);
    context.clip();
    const background = context.createLinearGradient(4, 4, 60, 60);
    background.addColorStop(0, `hsl(${hue} 82% ${43 + pulse * 8}%)`);
    background.addColorStop(1, `hsl(${(hue + 76) % 360} 76% 29%)`);
    context.fillStyle = background;
    context.fillRect(0, 0, ICON_SIZE, ICON_SIZE);

    // 斜向柔光扫过：标签尺寸下只保留一条宽亮带，避免细碎闪烁。
    const shineX = -42 + (frame % 9) * 14;
    const shine = context.createLinearGradient(shineX, 0, shineX + 34, 0);
    shine.addColorStop(0, 'rgba(255,255,255,0)');
    shine.addColorStop(0.5, `rgba(255,255,255,${0.08 + pulse * 0.15})`);
    shine.addColorStop(1, 'rgba(255,255,255,0)');
    context.fillStyle = shine;
    context.fillRect(0, 0, ICON_SIZE, ICON_SIZE);
    context.restore();

    context.save();
    roundedRect(context, 2, 2, 60, 60, 15);
    context.strokeStyle = `hsla(${hue}, 90%, 82%, ${0.5 + pulse * 0.35})`;
    context.lineWidth = 2;
    context.stroke();

    // 24×24 路径放大 2 倍后占 48×48，四边各留 8 像素。
    context.setTransform(2, 0, 0, 2, 8, 8);
    context.strokeStyle = `rgba(255, 253, 248, ${0.86 + pulse * 0.14})`;
    context.lineWidth = 1.8;
    context.lineCap = 'round';
    context.lineJoin = 'round';
    context.shadowColor = `hsla(${hue}, 100%, 78%, 0.85)`;
    context.shadowBlur = 2 + pulse * 2;
    const corners = new Path2D(
      'M3 7V5a2 2 0 0 1 2-2h2 M17 3h2a2 2 0 0 1 2 2v2 ' +
      'M21 17v2a2 2 0 0 1-2 2h-2 M7 21H5a2 2 0 0 1-2-2v-2',
    );
    context.stroke(corners);
    context.beginPath();
    context.arc(12, 12, 3, 0, Math.PI * 2);
    context.stroke();
    context.beginPath();
    context.moveTo(16, 16);
    context.lineTo(14.1, 14.1);
    context.stroke();
    context.restore();

    link.type = 'image/png';
    link.href = canvas.toDataURL('image/png');
  };

  const stop = () => {
    if (timer !== undefined) window.clearInterval(timer);
    timer = undefined;
  };
  const start = () => {
    stop();
    render();
    if (media.matches) return;
    timer = window.setInterval(() => {
      frame += 1;
      render();
    }, FRAME_INTERVAL_MS);
  };

  media.addEventListener('change', start);
  start();
  return () => {
    stop();
    media.removeEventListener('change', start);
    link.href = originalHref;
    link.type = originalType;
  };
}
