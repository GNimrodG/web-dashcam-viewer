import { useCallback, useState, useEffect } from "react";
import Box from "@mui/joy/Box";
import Header from "./Header";
import Sidebar from "./Sidebar";
import { VideoPair, fetchPair } from "../api";
import { useNavigate, Outlet, useLocation } from "react-router-dom";
import { parseRecordingHash } from "../utils/deep-link";

export default function Layout() {
  const [activePair, setActivePair] = useState<VideoPair | null>(null);
  const [pendingSeekRequest, setPendingSeekRequest] = useState<{
    pairId: string;
    timeSec: number;
    requestId: number;
  }>();
  const navigate = useNavigate();
  const location = useLocation();

  // Load pair from URL hash on mount (#<id>, or #<id>&t=<seconds> to start
  // playing at a moment, as other apps link to it)
  useEffect(() => {
    const link = parseRecordingHash(globalThis.location.hash);
    if (link) {
      fetchPair(link.pairId)
        .then((pair) => {
          if (pair) {
            setActivePair(pair);
            if (link.timeSec !== undefined) {
              setPendingSeekRequest({
                pairId: pair.id,
                timeSec: link.timeSec,
                requestId: Date.now(),
              });
              // Keep the plain #<id> form the rest of the app writes.
              globalThis.history.replaceState(
                null,
                "",
                `${globalThis.location.pathname}${globalThis.location.search}#${pair.id}`,
              );
            }
            if (location.pathname !== "/") {
              navigate("/");
            }
          }
        })
        .catch((err) => {
          console.error("Failed to load pair from hash:", err);
          // Clear invalid hash
          globalThis.history.replaceState(
            null,
            "",
            globalThis.location.pathname,
          );
        });
    }
  }, []);

  const handleSelectPair = (
    pair: VideoPair | null,
    initialTimeSec?: number,
  ) => {
    setActivePair(pair);
    setPendingSeekRequest(
      pair &&
        typeof initialTimeSec === "number" &&
        Number.isFinite(initialTimeSec)
        ? {
            pairId: pair.id,
            timeSec: Math.max(0, initialTimeSec),
            requestId: Date.now(),
          }
        : undefined,
    );

    // Update URL hash
    if (pair) {
      globalThis.location.hash = pair.id;
      if (location.pathname !== "/") {
        navigate("/");
      }
    } else {
      // Clear hash when no pair is selected
      globalThis.history.replaceState(
        null,
        "",
        globalThis.location.pathname + globalThis.location.search,
      );
    }
  };

  const consumePendingSeekRequest = useCallback((requestId: number) => {
    setPendingSeekRequest((currentRequest) =>
      currentRequest?.requestId === requestId ? undefined : currentRequest,
    );
  }, []);

  return (
    <Box sx={{ display: "flex", minHeight: "100dvh" }}>
      <Header />
      <Sidebar
        onSelectPair={handleSelectPair}
        selectedPairId={activePair?.id}
      />
      <Outlet
        context={{
          activePair,
          setActivePair,
          selectPair: handleSelectPair,
          pendingSeekRequest,
          consumePendingSeekRequest,
        }}
      />
    </Box>
  );
}
