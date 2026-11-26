import { createRoot } from 'react-dom/client';
import { App } from './app/App';
import './styles/base.css';
import './styles/auth.css';

const root = document.getElementById('root');
if (!root) throw new Error('React mount point is missing');

createRoot(root).render(<App />);
