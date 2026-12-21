// Keeps a page that fails to draw from taking the whole console with it: it says so in its place,
// and the other pages stay usable. A retry starts from fresh answers.
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { forgetCached } from './cached';
import { useI18n } from './i18n';

function Failed({ error, onRetry }: { error: Error; onRetry: () => void }) {
  const { t } = useI18n();
  return (
    <div className="empty" role="alert">
      <p>{t.common.pageFailed}</p>
      <p className="muted small mono">{error.message}</p>
      <button type="button" className="btn" onClick={onRetry}>{t.common.retry}</button>
    </div>
  );
}

export class Guard extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (error === null) return this.props.children;
    return <Failed error={error} onRetry={() => { forgetCached(); this.setState({ error: null }); }} />;
  }
}
