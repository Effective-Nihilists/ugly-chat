import React from "react";
import { useAppOptional } from "ugly-app/client";
import HomePage from "./HomePage";
const ChatHomePage = React.lazy(() => import("./ChatHomePage"));

// Root route ('' / https://ugly.chat/): the marketing landing when logged OUT,
// the conversation-home (ChatHomePage) when logged IN.
export default function RootPage(): React.ReactElement {
  const authed = useAppOptional() !== null;
  if (!authed) return <HomePage />;
  return (
    <React.Suspense fallback={null}>
      <ChatHomePage />
    </React.Suspense>
  );
}
