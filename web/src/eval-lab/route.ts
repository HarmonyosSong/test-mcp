import { APP_PREFIX } from '../auth/paths';

/** Frontend page path relative to APP_PREFIX → /xesapp-agent/eval-lab */
export const EVAL_LAB_PAGE_PATH = '/eval-lab';

export function isEvalLabRoute(pathname: string = window.location.pathname): boolean {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  const target = `${APP_PREFIX}${EVAL_LAB_PAGE_PATH}`.replace(/\/+$/, '');
  return normalized === target;
}

export function navigateToEvalLab(): void {
  const href = `${APP_PREFIX}${EVAL_LAB_PAGE_PATH}`;
  if (window.location.pathname === href) return;
  window.history.pushState({}, '', href);
  window.dispatchEvent(new PopStateEvent('popstate'));
}
