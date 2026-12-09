// Addresses Vigil's uptime watches check. Public addresses only, one line each.
// Add a site by adding a line; the watch id is "uptime-" plus the id here.
// Not listed on purpose: GrayPortal itself. If it is down, Vigil sees the
// connection fail, and a service cannot report its own outage.
export const UPTIME_TARGETS: readonly { id: string; label: string; url: string }[] = [
  { id: "grayhorizon", label: "Gray Horizon website", url: "https://grayhorizon.nz/" },
  { id: "osseus", label: "Osseus (portal)", url: "https://portal.grayhorizon.nz/" },
  { id: "vigil", label: "Vigil", url: "https://vigil.grayhorizon.nz/" },
  { id: "apex", label: "Apex Performance website", url: "https://apexperformancenz.com/" },
  { id: "dmrider", label: "DM Rider website", url: "https://dmrider.co.nz/" },
  { id: "emailtest", label: "Alert email test (temporary)", url: "https://vigil-email-test.invalid/" },
];
