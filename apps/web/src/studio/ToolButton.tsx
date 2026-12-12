import { Button } from "../components/ui/button";
import type { ComponentProps } from "react";
import { Tooltip, TooltipTrigger, TooltipPopup } from "../components/ui/tooltip";

export function ToolButton({ label, ...props }: ComponentProps<"button"> & { label: string }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<Button variant="ghost" size="sm" {...props} aria-label={label} />} />
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}
