import { APP_PREFIX } from '../auth/paths';

/** Frontend page path relative to APP_PREFIX → /xesapp-agent/evaluation */
export const EVALUATION_PAGE_PATH = '/evaluation';

export function evaluationPageHref(): string {
  return `${APP_PREFIX}${EVALUATION_PAGE_PATH}`;
}

export function isEvaluationRoute(pathname: string = window.location.pathname): boolean {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  const target = `${APP_PREFIX}${EVALUATION_PAGE_PATH}`.replace(/\/+$/, '');
  return normalized === target;
}

export function navigateToEvaluation(): void {
  const href = evaluationPageHref();
  if (`${window.location.pathname}${window.location.search}` === href) return;
  window.history.pushState({}, '', href);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export function navigateToChat(): void {
  const href = `${APP_PREFIX}/`;
  window.history.pushState({}, '', href);
  window.dispatchEvent(new PopStateEvent('popstate'));
}
