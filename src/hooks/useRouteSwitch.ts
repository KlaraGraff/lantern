import { useEffect, useState } from "react";
import { claimRouteSwitch, type AiRouteSwitch } from "../utils/aiSwitch";

/**
 * The switch line owed to the answer streaming on `eventName`, claimed for as
 * long as the component shows that answer. `null` until the router announces
 * one, and for any other request.
 */
export function useRouteSwitch(eventName: string | null): AiRouteSwitch | null {
  const [claimed, setClaimed] = useState<AiRouteSwitch | null>(null);
  useEffect(() => {
    if (!eventName) return;
    return claimRouteSwitch(eventName, setClaimed);
  }, [eventName]);
  return claimed && claimed.eventName === eventName ? claimed : null;
}
