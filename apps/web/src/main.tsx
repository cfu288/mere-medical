import * as ReactDOM from 'react-dom/client';
import App from './app/App';
import * as serviceWorkerRegistration from './serviceWorkerRegistration';

const root = ReactDOM.createRoot(
  document.getElementById('root') as HTMLElement,
);
// Insecure contexts keep the message written by the inline script in index.html.
if (window.isSecureContext) {
  root.render(<App />);
}

serviceWorkerRegistration.register();
