import { StrictMode, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@arco-design/web-react/dist/css/arco.css';
import App from './App';
import { SessionGate } from './auth';
import { startAnimatedFavicon } from './animatedFavicon';
import { OpeningSequence } from './components/opening/OpeningSequence';
import './styles.css';
import './retro.css';

function Workbench() {
  const [showOpening, setShowOpening] = useState(true);
  const closeOpening = useCallback(() => setShowOpening(false), []);

  useEffect(() => startAnimatedFavicon(), []);

  return (
    <>
      <App />
      {showOpening && <OpeningSequence onComplete={closeOpening} />}
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SessionGate>
      <Workbench />
    </SessionGate>
  </StrictMode>,
);
