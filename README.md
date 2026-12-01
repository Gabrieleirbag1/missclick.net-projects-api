# missclick.net-projects-api

This is a Node.js API for the missclick.net projects. It provides endpoints to retrieve project data and manage project-related operations.

# Create a .env file with the following command to generate a random session secret:
printf '\nSESSION_SECRET=%s\n' "$(openssl rand -hex 32)" >> .env