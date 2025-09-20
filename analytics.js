class AnalyticsDashboard {
    constructor() {
        this.room = new WebsimSocket();
        this.charts = {};
        this.currentUser = null;
        this.sessionStartTime = Date.now();
        this.isInitialized = false;
        this.sessionRecordId = null;
        this.engagementBuckets = [0, 0, 0, 0, 0];
        this.retentionSeries = [0, 0, 0, 0, 0, 0];
        
        this.initializeDashboard();
    }

    async initializeDashboard() {
        try {
            await this.room.initialize();
            this.currentUser = await window.websim.getCurrentUser();
            
            // Track this session
            await this.trackUserSession();
            
            // Set up real-time tracking
            this.setupRealTimeTracking();
            
            // Load historical data and render dashboard
            await this.loadDashboardData();
            
            // Set up automatic updates
            this.setupAutoUpdates();
            
            this.isInitialized = true;
            console.log('Analytics dashboard initialized');
        } catch (error) {
            console.error('Failed to initialize analytics dashboard:', error);
        }
    }

    async trackUserSession() {
        const today = new Date().toISOString().split('T')[0];
        
        // Create session record
        const session = await this.room.collection('analytics_session').create({
            date: today, username: this.currentUser.username, session_start: new Date().toISOString(), session_end: null, duration: 0
        });
        this.sessionRecordId = session.id;

        // Track daily active user
        const existingDau = await this.room.collection('analytics_dau')
            .filter({ date: today, username: this.currentUser.username }).getList();
            
        if (existingDau.length === 0) {
            await this.room.collection('analytics_dau').create({ date: today, username: this.currentUser.username });
        }

        // Set up session end tracking
        window.addEventListener('beforeunload', () => {
            this.endSession();
        });

        // Track engagement every 30 seconds
        setInterval(() => {
            this.updateEngagementTime();
        }, 30000);
    }

    async endSession() {
        const sessionDuration = Date.now() - this.sessionStartTime;
        let targetId = this.sessionRecordId;
        if (!targetId) {
            const sessions = await this.room.collection('analytics_session')
                .filter({ username: this.currentUser.username, session_end: null }).getList();
            targetId = sessions?.[0]?.id;
        }
        if (targetId) {
            await this.room.collection('analytics_session').update(targetId, {
                session_end: new Date().toISOString(),
                duration: Math.floor(sessionDuration / 1000)
            });
        }
    }

    setupRealTimeTracking() {
        // Track concurrent users via presence
        this.room.updatePresence({
            isActive: true,
            lastSeen: Date.now(),
            username: this.currentUser.username
        });

        // Update presence every 10 seconds
        setInterval(() => {
            this.room.updatePresence({
                lastSeen: Date.now()
            });
        }, 10000);

        // Listen for presence changes
        this.room.subscribePresence((presence) => {
            this.updateConcurrentUsers(presence);
        });
    }

    updateConcurrentUsers(presence) {
        const now = Date.now();
        const fiveMinutesAgo = now - (5 * 60 * 1000);
        
        const activeUsers = Object.values(presence).filter(user => 
            user.isActive && user.lastSeen > fiveMinutesAgo
        ).length;

        document.getElementById('concurrentUsers').textContent = activeUsers;
        
        // Update CCU chart
        this.updateCCUChart(activeUsers);
        
        // Track CCU in database for historical data
        this.trackCCU(activeUsers);
    }

    async trackCCU(count) {
        const now = new Date();
        const timestamp = now.toISOString();
        const hourKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}`;
        
        await this.room.collection('analytics_ccu').create({
            timestamp,
            hour_key: hourKey,
            concurrent_users: count
        });
    }

    async loadDashboardData() {
        await this.loadDAUData();
        await this.loadEngagementData();
        await this.loadRetentionData();
        await this.initializeCharts();
        this.updateLastUpdatedTime();
    }

    async loadDAUData() {
        const today = new Date().toISOString().split('T')[0];
        const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        
        const todayList = await this.room.collection('analytics_dau').filter({ date: today }).getList();
        const todayUsers = new Set(todayList.map(u => u.username)).size;
        
        const yList = await this.room.collection('analytics_dau').filter({ date: yesterday }).getList();
        const yesterdayUsers = new Set(yList.map(u => u.username)).size;

        document.getElementById('dailyActiveUsers').textContent = todayUsers;
        
        const change = todayUsers - yesterdayUsers;
        const changeElement = document.getElementById('dauChange');
        if (change > 0) {
            changeElement.textContent = `+${change} from yesterday`;
            changeElement.className = 'metric-change positive';
        } else if (change < 0) {
            changeElement.textContent = `${change} from yesterday`;
            changeElement.className = 'metric-change negative';
        } else {
            changeElement.textContent = 'No change from yesterday';
            changeElement.className = 'metric-change neutral';
        }
    }

    async loadEngagementData() {
        const today = new Date().toISOString().split('T')[0];
        const sessions = await this.room.collection('analytics_session')
            .filter({ date: today }).getList();

        const totalDuration = sessions.reduce((sum, s) => sum + (s.duration || 0), 0);
        const sessionsWithDuration = sessions.filter(s => s.duration > 0).length;
        
        const avgDuration = sessionsWithDuration > 0
            ? totalDuration / sessionsWithDuration
            : 0;

        const minutes = Math.floor(avgDuration / 60);
        const seconds = Math.floor(avgDuration % 60);
        
        document.getElementById('avgEngagementTime').textContent = 
            `${minutes}m ${seconds}s`;
        // compute engagement distribution buckets (seconds): <60, 60-300, 300-900, 900-1800, 1800+
        const buckets = [0, 0, 0, 0, 0];
        sessions.forEach(s => {
            const d = Number(s.duration || 0);
            if (d < 60) buckets[0]++; else if (d < 300) buckets[1]++; else if (d < 900) buckets[2]++;
            else if (d < 1800) buckets[3]++; else buckets[4]++;
        });
        this.engagementBuckets = buckets;
        if (this.charts.engagement) { this.charts.engagement.data.datasets[0].data = buckets; this.charts.engagement.update('none'); }
    }

    async loadRetentionData() {
        // Get today's date in YYYY-MM-DD format (UTC)
        const todayStr = new Date().toISOString().split('T')[0];
        
        // This function fetches unique active users for a given date string
        const getActiveUsersForDate = async (dateStr) => {
            const dauList = await this.room.collection('analytics_dau').filter({ date: dateStr }).getList();
            return new Set(dauList.map(u => u.username));
        };

        // --- Standard Cohort Retention Calculation ---
        // We will analyze the cohort of users who were first active 7 days ago.
        // Then, we'll see what percentage of them returned on Day 1, Day 2, Day 3, and Day 7 after their first appearance.

        const cohortStartDateStr = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        
        const cohortUsers = await getActiveUsersForDate(cohortStartDateStr);

        if (cohortUsers.size === 0) {
            console.log("No users in the 7-day-ago cohort to analyze.");
            this.retentionSeries = [0, 0, 0, 0];
        } else {
             // Define the retention periods to check *after* the cohort start date
            const offsets = [1, 2, 3, 7];

            const rates = await Promise.all(offsets.map(async (day) => {
                const cohortStartDate = new Date(cohortStartDateStr);
                const returnDate = new Date(cohortStartDate.getTime() + day * 24 * 60 * 60 * 1000);
                const returnDateStr = returnDate.toISOString().split('T')[0];
                
                // Get users who were active on the specific return day
                const returningDayUsers = await getActiveUsersForDate(returnDateStr);

                // Find how many users from the cohort also returned on this specific day
                const retainedUsersCount = [...cohortUsers].filter(user => returningDayUsers.has(user)).length;
                
                // Calculate retention rate
                const rate = (retainedUsersCount / cohortUsers.size) * 100;
                return +rate.toFixed(1);
            }));
            this.retentionSeries = rates;
        }

        // Update the UI
        // Display 7-day retention in the metric card (index 3 corresponds to offset 7)
        document.getElementById('userRetention').textContent = `${this.retentionSeries[3] || 0}%`;

        // Update the retention chart
        if (this.charts.retention) {
            this.charts.retention.data.datasets[0].data = this.retentionSeries;
            this.charts.retention.update('none');
        }

        // Save/update the calculated retention data for today
        const existing = await this.room.collection('analytics_retention').filter({ date: todayStr }).getList();
        const payload = {
            date: todayStr,
            d1: this.retentionSeries[0] || 0,
            d2: this.retentionSeries[1] || 0,
            d3: this.retentionSeries[2] || 0,
            d7: this.retentionSeries[3] || 0,
            d14: 0, // Not calculated in this model
            d30: 0  // Not calculated in this model
        };

        if (existing.length > 0) {
            await this.room.collection('analytics_retention').update(existing[0].id, payload);
        } else {
            await this.room.collection('analytics_retention').create(payload);
        }
    }

    async initializeCharts() {
        // Destroy existing charts before recreating to avoid "canvas already in use" errors
        Object.values(this.charts).forEach(c => c && typeof c.destroy === 'function' && c.destroy());
        this.charts = {};
        
        await this.initializeDAUChart();
        this.initializeCCUChart();
        this.initializeEngagementChart();
        this.initializeRetentionChart();
    }

    async initializeDAUChart() {
        const ctx = document.getElementById('dauChart').getContext('2d');
        const dauData = await this.getLast30DaysDAU();
        
        this.charts.dau = new Chart(ctx, {
            type: 'line',
            data: {
                labels: dauData.labels,
                datasets: [{
                    label: 'Daily Active Users',
                    data: dauData.values,
                    borderColor: '#3b82f6',
                    backgroundColor: 'rgba(59, 130, 246, 0.1)',
                    tension: 0.4,
                    fill: true
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                scales: {
                    y: {
                        beginAtZero: true,
                        ticks: {
                            precision: 0
                        }
                    }
                }
            }
        });
    }

    initializeCCUChart() {
        const ctx = document.getElementById('ccuChart').getContext('2d');
        
        this.charts.ccu = new Chart(ctx, {
            type: 'line',
            data: {
                labels: [],
                datasets: [{
                    label: 'Concurrent Users',
                    data: [],
                    borderColor: '#10b981',
                    backgroundColor: 'rgba(16, 185, 129, 0.1)',
                    tension: 0.4,
                    fill: true
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                scales: {
                    y: {
                        beginAtZero: true,
                        ticks: {
                            precision: 0
                        }
                    }
                }
            }
        });
    }

    initializeEngagementChart() {
        const ctx = document.getElementById('engagementChart').getContext('2d');
        
        this.charts.engagement = new Chart(ctx, {
            type: 'doughnut',
            data: {
                labels: ['< 1min', '1-5min', '5-15min', '15-30min', '30min+'],
                datasets: [{
                    data: this.engagementBuckets,
                    backgroundColor: [
                        '#ef4444',
                        '#f97316',
                        '#eab308',
                        '#22c55e',
                        '#3b82f6'
                    ]
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false
            }
        });
    }

    initializeRetentionChart() {
        const ctx = document.getElementById('retentionChart').getContext('2d');
        const labels = ['Day 1', 'Day 2', 'Day 3', 'Day 7'];
        this.charts.retention = new Chart(ctx, { 
            type: 'bar', 
            data: { 
                labels: labels, 
                datasets: [{ 
                    label: 'Retention Rate (%) for 7-Day-Old Cohort', 
                    data: this.retentionSeries, 
                    backgroundColor: '#8b5cf6' 
                }] 
            }, 
            options: { 
                responsive: true, 
                maintainAspectRatio: false, 
                scales: { 
                    y: { 
                        beginAtZero: true, 
                        max: 100, 
                        ticks: { 
                            callback: v => v + '%' 
                        } 
                    } 
                } 
            } 
        });
    }

    updateCCUChart(currentUsers) {
        if (!this.charts.ccu) return;
        
        const now = new Date();
        const timeLabel = now.toLocaleTimeString('en-US', { 
            hour: '2-digit', 
            minute: '2-digit' 
        });
        
        const chart = this.charts.ccu;
        chart.data.labels.push(timeLabel);
        chart.data.datasets[0].data.push(currentUsers);
        
        // Keep only last 24 data points (last 4 hours if updating every 10 minutes)
        if (chart.data.labels.length > 24) {
            chart.data.labels.shift();
            chart.data.datasets[0].data.shift();
        }
        
        chart.update('none');
    }

    async getLast30DaysDAU() {
        const labels = []; const values = [];
        for (let i = 29; i >= 0; i--) {
            const date = new Date(Date.now() - i * 86400000);
            const dateStr = date.toISOString().split('T')[0];
            const list = await this.room.collection('analytics_dau').filter({ date: dateStr }).getList();
            const dayUsers = new Set(list.map(u => u.username)).size;
            labels.push(date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })); values.push(dayUsers);
        }
        return { labels, values };
    }

    setupAutoUpdates() {
        // Update dashboard every 30 seconds
        setInterval(async () => {
            if (this.isInitialized) {
                await this.loadDashboardData();
            }
        }, 30000);
        
        // Update timestamp every second
        setInterval(() => {
            this.updateLastUpdatedTime();
        }, 1000);
    }

    updateLastUpdatedTime() {
        const now = new Date();
        document.getElementById('lastUpdated').textContent = 
            now.toLocaleTimeString('en-US', { 
                hour: '2-digit', 
                minute: '2-digit', 
                second: '2-digit' 
            });
    }

    updateEngagementTime() {
        const currentDuration = Math.floor((Date.now() - this.sessionStartTime) / 1000);
        this.room.updatePresence({ lastSeen: Date.now(), sessionDuration: currentDuration });
        if (this.sessionRecordId) {
            this.room.collection('analytics_session').update(this.sessionRecordId, { duration: currentDuration });
        }
    }
}

// Initialize the dashboard when the page loads
document.addEventListener('DOMContentLoaded', () => {
    new AnalyticsDashboard();
});