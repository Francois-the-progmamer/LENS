import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App.jsx';
import { AuthProvider, SavedPlacesProvider } from './auth/AuthContext.jsx';
import { PlaceDataProvider } from './data/PlaceDataContext.jsx';
import './styles.css';

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <BrowserRouter>
      <AuthProvider>
        <PlaceDataProvider>
          <SavedPlacesProvider>
            <App />
          </SavedPlacesProvider>
        </PlaceDataProvider>
      </AuthProvider>
    </BrowserRouter>
  </React.StrictMode>,
);
