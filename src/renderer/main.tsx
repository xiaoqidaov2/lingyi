import { createRoot } from 'react-dom/client';
import { App } from './App.js';

const container = document.getElementById('root');
if (container === null) throw new Error('缺少挂载点 #root');
createRoot(container).render(<App />);
