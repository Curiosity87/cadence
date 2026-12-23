import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router";
import { I18nProvider } from "./i18n.tsx";
import { Landing } from "./pages/Landing.tsx";
import { Forgot, Login, Reset, Signup } from "./pages/auth/Auth.tsx";
import { AppLayout } from "./pages/app/AppLayout.tsx";
import { Availability } from "./pages/app/Availability.tsx";
import { EventTypeEditor } from "./pages/app/EventTypeEditor.tsx";
import { EventTypes } from "./pages/app/EventTypes.tsx";
import { Meetings } from "./pages/app/Meetings.tsx";
import { Settings } from "./pages/app/Settings.tsx";
import { BookingPage } from "./pages/booking/BookingPage.tsx";
import { EventPage } from "./pages/booking/EventPage.tsx";
import { HostPage } from "./pages/booking/HostPage.tsx";
import "./styles.css";

// Inside an iframe on another site: drop the page margins so the booking card fills the frame.
if (window.self !== window.top) document.documentElement.classList.add("embedded");

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <I18nProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/" element={<Landing />} />
          <Route path="/login" element={<Login />} />
          <Route path="/signup" element={<Signup />} />
          <Route path="/forgot" element={<Forgot />} />
          <Route path="/reset/:token" element={<Reset />} />
          <Route path="/app" element={<AppLayout />}>
            <Route index element={<EventTypes />} />
            <Route path="event-types/:id" element={<EventTypeEditor />} />
            <Route path="meetings" element={<Meetings />} />
            <Route path="availability" element={<Availability />} />
            <Route path="settings" element={<Settings />} />
          </Route>
          <Route path="/booking/:token" element={<BookingPage />} />
          <Route path="/:host" element={<HostPage />} />
          <Route path="/:host/:event" element={<EventPage />} />
        </Routes>
      </BrowserRouter>
    </I18nProvider>
  </StrictMode>,
);
