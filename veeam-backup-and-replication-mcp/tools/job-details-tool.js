// tools/job-details-tool.js
import fetch from "node-fetch";
import { httpsAgent } from "./shared/https-agent.js";
import { getAuth, notAuthenticatedResponse } from "./shared/auth-store.js";
import { z } from "zod";

export default function(server) {
  // Add job details tool
  server.tool(
    "get-job-details",
    {
      jobId: z.string().uuid().describe("ID of the backup job to get details for"),
      includeSessions: z.boolean().default(true).describe("Include recent sessions for this job"),
      sessionLimit: z.number().min(1).max(100).default(10).describe("Maximum number of recent sessions to retrieve")
    },
    async (params) => {
      try {
        const auth = getAuth();
        if (!auth) return notAuthenticatedResponse();

        const { host, port, token, apiVersion } = auth;
        const {
          jobId,
          includeSessions = true,
          sessionLimit = 10
        } = params;

        if (!jobId) {
          return {
            content: [{
              type: "text",
              text: "Job ID is required. Please provide a valid job ID."
            }],
            isError: true
          };
        }

        // Get job details
        const jobUrl = `https://${host}:${port}/api/v1/jobs/${jobId}`;

        const jobResponse = await fetch(jobUrl, {
          method: 'GET',
          headers: {
            'accept': 'application/json',
            'x-api-version': apiVersion,
            'Authorization': `Bearer ${token}`
          },
          agent: httpsAgent
        });

        if (!jobResponse.ok) {
          const errorText = await jobResponse.text();
          throw new Error(`Failed to fetch job details: ${jobResponse.status} ${jobResponse.statusText} - ${errorText}`);
        }

        const jobData = await jobResponse.json();

        let result = {
          job: {
            id: jobData.id,
            name: jobData.name,
            type: jobData.type,
            state: jobData.state,
            platformName: jobData.platformName,
            description: jobData.description,
            scheduleEnabled: jobData.scheduleEnabled,
            scheduleType: jobData.scheduleType,
            lastRun: jobData.lastRun,
            nextRun: jobData.nextRun,
            retryCount: jobData.retryCount,
            retryWait: jobData.retryWait,
            result: jobData.result?.result || 'Unknown',
            message: jobData.result?.message || 'No message'
          }
        };

        // Get recent sessions for this job if requested
        if (includeSessions) {
          const sessionsUrl = `https://${host}:${port}/api/v1/sessions?limit=${sessionLimit}&jobIdFilter=${jobId}`;

          const sessionsResponse = await fetch(sessionsUrl, {
            method: 'GET',
            headers: {
              'accept': 'application/json',
              'x-api-version': apiVersion,
              'Authorization': `Bearer ${token}`
            },
            agent: httpsAgent
          });

          if (sessionsResponse.ok) {
            const sessionsData = await sessionsResponse.json();

            result.sessions = {
              summary: `Found ${sessionsData.data?.length || 0} recent sessions for job '${jobData.name}'`,
              sessions: sessionsData.data?.map(session => ({
                id: session.id,
                sessionType: session.sessionType,
                state: session.state,
                creationTime: session.creationTime,
                endTime: session.endTime,
                progressPercent: session.progressPercent,
                result: session.result?.result || 'Unknown',
                message: session.result?.message || 'No message'
              })) || [],
              pagination: sessionsData.pagination
            };
          } else {
            result.sessions = {
              summary: "Failed to retrieve sessions for this job",
              error: `HTTP ${sessionsResponse.status}: ${sessionsResponse.statusText}`,
              sessions: []
            };
          }
        }

        return {
          content: [{
            type: "text",
            text: JSON.stringify(result, null, 2)
          }]
        };
      } catch (error) {
        return {
          content: [{
            type: "text",
            text: `Error fetching job details: ${error.message}\n\n` +
                  `Debugging tips:\n` +
                  `1. Check if you're authenticated: call auth-vbr first\n` +
                  `2. Verify the job ID is correct\n` +
                  `3. Check your user permissions\n` +
                  `4. Use get-backup-jobs to find valid job IDs`
          }],
          isError: true
        };
      }
    }
  );
}
